package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

// progress tracks one active test for a credential.
type progress struct {
	ID         string `json:"id,omitempty"`
	Effort     string `json:"effort,omitempty"`
	Variant    string `json:"variant,omitempty"`
	Test       string `json:"test"`
	Model      string `json:"model"`
	Done       int    `json:"done"`
	Total      int    `json:"total"`
	Cancelling bool   `json:"cancelling,omitempty"`
	cancel     context.CancelFunc
}

type pelicanRunOptions struct{ model, effort, variant string }

type runKey struct {
	credentialID, test string
	pelican            pelicanRunOptions
}

var nextRunID uint64

// running holds active tests, guarded by mu.
var running = map[runKey]*progress{}

// runRequest selects the credentials a test runs on and its model. ModelCatalog lists the models of the
// credentials whose model list the page could read.
type runRequest struct {
	CredentialIDs []string            `json:"credential_ids"`
	All           bool                `json:"all"`
	Model         string              `json:"model"`
	ModelCatalog  map[string][]string `json:"model_catalog,omitempty"`
	pelican       pelicanRunOptions
}

type runSummary struct {
	Started   int `json:"started"`
	Busy      int `json:"busy,omitempty"`
	Skipped   int `json:"skipped,omitempty"`
	Unchecked int `json:"unchecked,omitempty"`
}

// startRuns starts test, which takes total steps, on each selected credential not already running it. Credentials
// whose model list lacks the model get skip instead, which runs with mu held. run goes in a goroutine of its
// own, with a context that ends when the run is cancelled or the plugin quiesces.
func startRuns(test string, req runRequest, total int, skip func(id string), run func(ctx context.Context, auth credential, p *progress)) managementResponse {
	auths, err := selectedCredentials(req.CredentialIDs, req.All)
	if err != nil {
		return jsonError(http.StatusBadGateway, err.Error())
	}
	return startCredentialRuns(test, req, auths, total, skip, run)
}

func startCredentialRuns(test string, req runRequest, auths []credential, total int, skip func(string), run func(context.Context, credential, *progress)) managementResponse {
	if len(auths) == 0 {
		return jsonError(http.StatusBadRequest, "没有可测试的已启用凭证")
	}
	mu.Lock()
	defer mu.Unlock()
	if runCtx.Err() != nil {
		return jsonError(http.StatusServiceUnavailable, "插件正在停止，请稍后重试")
	}
	summary := runSummary{}
	for _, auth := range auths {
		key := runKey{credentialID: auth.ID, test: test, pelican: req.pelican}
		if running[key] != nil {
			summary.Busy++
			continue
		}
		if known, supported := credentialSupportsModel(req.ModelCatalog, auth.ID, req.Model); known && !supported {
			skip(auth.ID)
			summary.Skipped++
			continue
		} else if !known {
			summary.Unchecked++
		}
		summary.Started++
		launchRun(key, auth, req.Model, total, run)
	}
	if summary.Skipped > 0 {
		_ = saveStateLocked()
	}
	return jsonResponse(http.StatusOK, summary)
}

func launchRun(key runKey, auth credential, model string, total int, run func(context.Context, credential, *progress)) {
	nextRunID++
	ctx, cancel := context.WithCancel(runCtx)
	p := &progress{ID: strconv.FormatUint(nextRunID, 10), Test: key.test, Model: model, Effort: key.pelican.effort, Variant: key.pelican.variant, Total: total, cancel: cancel}
	running[key] = p
	tasks.Add(1)
	go func() {
		defer tasks.Done()
		defer func() {
			cancel()
			mu.Lock()
			delete(running, key)
			mu.Unlock()
		}()
		run(ctx, auth, p)
	}()
}

func activeRunsLocked() (map[string]map[string]*progress, map[string][]*progress) {
	active := make(map[string]map[string]*progress)
	pelicans := make(map[string][]*progress)
	for key, p := range running {
		if key.test == "pelican" {
			pelicans[key.credentialID] = append(pelicans[key.credentialID], p)
			continue
		}
		if active[key.credentialID] == nil {
			active[key.credentialID] = make(map[string]*progress)
		}
		active[key.credentialID][key.test] = p
	}
	for _, group := range pelicans {
		slices.SortFunc(group, func(a, b *progress) int {
			if len(a.ID) != len(b.ID) {
				return len(a.ID) - len(b.ID)
			}
			return strings.Compare(a.ID, b.ID)
		})
	}
	return active, pelicans
}

// cancelResponse stops a specific run, a test type, or all tests on selected credentials.
func cancelResponse(body []byte) managementResponse {
	var req struct {
		CredentialIDs []string `json:"credential_ids"`
		Test          string   `json:"test"`
		RunID         string   `json:"run_id"`
	}
	if json.Unmarshal(body, &req) != nil {
		return jsonError(http.StatusBadRequest, "请求格式错误")
	}
	mu.Lock()
	defer mu.Unlock()
	count := 0
	for key, p := range running {
		if slices.Contains(req.CredentialIDs, key.credentialID) && (req.Test == "" || req.Test == key.test) && (req.RunID == "" || req.RunID == p.ID) {
			p.Cancelling = true
			p.cancel()
			count++
		}
	}
	return jsonResponse(http.StatusOK, map[string]int{"cancelled": count})
}
