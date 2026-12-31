package plugin

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	credentialSourceFile     = "auth_files"
	credentialSourceProvider = "ai_providers"
)

type credential struct {
	ID           string `json:"id"`
	Provider     string `json:"provider"`
	Source       string `json:"source"`
	Name         string `json:"name"`
	BaseURL      string `json:"base_url,omitempty"`
	ProviderName string `json:"provider_name,omitempty"`
	Email        string `json:"email,omitempty"`
	PlanType     string `json:"plan_type,omitempty"`
	Priority     int    `json:"priority"`
	Disabled     bool   `json:"disabled"`
	SIWCBound    bool   `json:"siwc_bound"`
	UseSIWC      bool   `json:"use_siwc"`
	// CPA marks enabled credentials unavailable while they cool down, e.g. after exhausting quota.
	Unavailable    bool      `json:"unavailable,omitempty"`
	StatusMessage  string    `json:"status_message,omitempty"`
	NextRetryAfter time.Time `json:"next_retry_after,omitzero"`
	AuthIndex      string    `json:"-"`
}

type hostAuthFile struct {
	ID             string    `json:"id"`
	AuthIndex      string    `json:"auth_index"`
	Name           string    `json:"name"`
	Provider       string    `json:"provider"`
	Type           string    `json:"type"`
	Label          string    `json:"label"`
	Source         string    `json:"source"`
	Path           string    `json:"path"`
	RuntimeOnly    bool      `json:"runtime_only"`
	Account        string    `json:"account"`
	AccountType    string    `json:"account_type"`
	AccountID      string    `json:"account_id"`
	BaseURL        string    `json:"base_url"`
	Email          string    `json:"email"`
	PlanType       string    `json:"plan_type"`
	Priority       int       `json:"priority"`
	Disabled       bool      `json:"disabled"`
	Unavailable    bool      `json:"unavailable"`
	StatusMessage  string    `json:"status_message"`
	NextRetryAfter time.Time `json:"next_retry_after"`
}

func credentials() ([]credential, error) {
	raw, err := hostCall("host.auth.list", map[string]any{})
	if err != nil {
		return nil, fmt.Errorf("读取凭证失败：%w", err)
	}
	var list struct {
		Files []hostAuthFile `json:"files"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, fmt.Errorf("解析凭证列表失败：%w", err)
	}
	if list.Files == nil {
		return nil, fmt.Errorf("CPA 返回的凭证列表无效")
	}
	byID, now := make(map[string]credential, len(list.Files)), time.Now()
	for _, file := range list.Files {
		provider := strings.ToLower(strings.TrimSpace(file.Provider))
		if provider == "" {
			provider = strings.ToLower(strings.TrimSpace(file.Type))
		}
		if strings.TrimSpace(file.ID) == "" || provider == "" {
			continue
		}
		auth := credential{
			ID: file.ID, AuthIndex: file.AuthIndex, Name: file.Name, Provider: provider,
			Email: file.Email, PlanType: file.PlanType, Priority: file.Priority, Disabled: file.Disabled,
			Source: credentialSourceFile,
		}
		// Like CPA's scheduler, treat a cooldown as over once its retry time passes, even if the flag remains.
		if file.Unavailable && !file.Disabled && (file.NextRetryAfter.IsZero() || file.NextRetryAfter.After(now)) {
			auth.Unavailable, auth.StatusMessage, auth.NextRetryAfter = true, strings.TrimSpace(file.StatusMessage), file.NextRetryAfter
		}
		source := strings.ToLower(strings.TrimSpace(file.Source))
		if file.RuntimeOnly || source == "config" || strings.HasPrefix(source, "config:") || (source == "memory" && file.Path == "") {
			auth.Source, auth.Name, auth.Email, auth.AuthIndex, auth.PlanType = credentialSourceProvider, auth.ID, "", "", ""
			auth.BaseURL = strings.TrimSpace(file.BaseURL)
			if accountID := strings.TrimSpace(file.AccountID); accountID != "" {
				auth.Name = accountID
			} else if strings.EqualFold(file.AccountType, "api_key") && strings.TrimSpace(file.Account) != "" {
				auth.Name = previewAPIKey(file.Account)
			}
			if (provider == "openai-compatibility" || strings.HasPrefix(provider, "openai-compatible-")) && strings.TrimSpace(file.Label) != "" {
				auth.ProviderName = strings.TrimSpace(file.Label)
			}
		}
		if auth.Name == "" {
			auth.Name = auth.ID
		}
		byID[auth.ID] = auth
	}
	auths := make([]credential, 0, len(byID))
	for _, auth := range byID {
		auths = append(auths, auth)
	}
	sort.Slice(auths, func(i, j int) bool {
		if auths[i].Name == auths[j].Name {
			return auths[i].ID < auths[j].ID
		}
		return auths[i].Name < auths[j].Name
	})
	return auths, nil
}

func previewAPIKey(value string) string {
	value = strings.TrimSpace(value)
	if len(value) <= 12 {
		return strings.Repeat("*", len(value))
	}
	return value[:6] + "…" + value[len(value)-4:]
}

func selectedCredentials(ids []string, all bool) ([]credential, error) {
	auths, err := credentials()
	if err != nil {
		return nil, err
	}
	wanted := make(map[string]bool, len(ids))
	for _, id := range ids {
		wanted[id] = true
	}
	selected := auths[:0]
	for _, auth := range auths {
		if !auth.Disabled && !auth.Unavailable && (all || wanted[auth.ID]) {
			selected = append(selected, auth)
		}
	}
	return selected, nil
}

func filterModelIDs(ids []string) []string {
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || strings.Contains(strings.ToLower(id), "image") {
			continue
		}
		if _, dup := seen[id]; !dup {
			seen[id] = struct{}{}
			out = append(out, id)
		}
	}
	sort.Strings(out)
	return out
}

func publishedModels(auths []credential) ([]string, string) {
	if raw, err := hostCall("host.model.catalog", map[string]any{}); err == nil {
		var list struct {
			Models []struct {
				ID string `json:"id"`
			} `json:"models"`
		}
		if err := json.Unmarshal(raw, &list); err != nil || list.Models == nil {
			return nil, "CPA 返回的模型列表格式无效"
		}
		ids := make([]string, len(list.Models))
		for i, entry := range list.Models {
			ids[i] = entry.ID
		}
		return filterModelIDs(ids), ""
	}
	catalog, err := credentialModelCatalog()
	if err != nil {
		return nil, "读取模型列表失败：" + err.Error()
	}
	var ids []string
	for _, auth := range auths {
		if !auth.Disabled {
			ids = append(ids, catalog[auth.ID]...)
		}
	}
	return filterModelIDs(ids), ""
}

func credentialModelCatalog() (map[string][]string, error) {
	raw, err := hostCall("host.auth.models", map[string]any{})
	if err != nil {
		return nil, err
	}
	var resp struct {
		Credentials []struct {
			ID     string   `json:"id"`
			Models []string `json:"models"`
		} `json:"credentials"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil || resp.Credentials == nil {
		return nil, fmt.Errorf("CPA 返回的凭证模型列表无效")
	}
	catalog := make(map[string][]string, len(resp.Credentials))
	for _, entry := range resp.Credentials {
		id := strings.TrimSpace(entry.ID)
		if id == "" || entry.Models == nil {
			continue
		}
		catalog[id] = entry.Models
	}
	return catalog, nil
}

// A missing or nil catalog entry means support is unknown, not unsupported.
func credentialSupportsModel(catalog map[string][]string, id, model string) (known, supported bool) {
	models, ok := catalog[id]
	if !ok || models == nil {
		return false, false
	}
	base := model
	if strings.HasSuffix(base, ")") {
		if i := strings.LastIndex(base, "("); i >= 0 {
			base = base[:i]
		}
	}
	for _, candidate := range models {
		if candidate == model || candidate == base {
			return true, true
		}
	}
	return true, false
}

func updateCredentialResponse(body []byte) managementResponse {
	var req struct {
		ID       string `json:"id"`
		Disabled *bool  `json:"disabled"`
		UseSIWC  *bool  `json:"use_siwc"`
	}
	if json.Unmarshal(body, &req) != nil || strings.TrimSpace(req.ID) == "" || (req.Disabled == nil && req.UseSIWC == nil) {
		return jsonError(http.StatusBadRequest, "请求格式错误")
	}
	mu.Lock()
	if running[req.ID] != nil || updating[req.ID] {
		mu.Unlock()
		return jsonError(http.StatusConflict, "凭证正在测试或保存，请稍后重试")
	}
	updating[req.ID] = true
	mu.Unlock()
	defer func() {
		mu.Lock()
		delete(updating, req.ID)
		mu.Unlock()
	}()
	auths, err := credentials()
	if err != nil {
		return jsonError(http.StatusBadGateway, err.Error())
	}
	i := slices.IndexFunc(auths, func(a credential) bool { return a.ID == req.ID })
	if i < 0 {
		return jsonError(http.StatusNotFound, "找不到该凭证")
	}
	auth := auths[i]
	if auth.Source != credentialSourceFile || auth.AuthIndex == "" {
		return jsonError(http.StatusBadRequest, "仅支持修改认证文件凭证")
	}
	if req.UseSIWC != nil && auth.Provider != "codex" {
		return jsonError(http.StatusBadRequest, "仅 Codex 认证文件支持 SIWC")
	}
	raw, err := hostCall("host.auth.get", map[string]string{"auth_index": auth.AuthIndex})
	if err != nil {
		return jsonError(http.StatusBadGateway, "读取认证文件失败："+err.Error())
	}
	var file struct {
		Name string          `json:"name"`
		JSON json.RawMessage `json:"json"`
	}
	var doc map[string]json.RawMessage
	if json.Unmarshal(raw, &file) != nil || json.Unmarshal(file.JSON, &doc) != nil || doc == nil {
		return jsonError(http.StatusBadGateway, "认证文件格式无效")
	}
	// host.auth.save writes only to authDir/<basename>; reject nested or virtual auth records.
	name := strings.TrimSpace(file.Name)
	if name == "" || !strings.EqualFold(name, auth.ID) || strings.ContainsAny(name, "/\\") || !strings.HasSuffix(strings.ToLower(name), ".json") {
		return jsonError(http.StatusBadRequest, "仅支持修改根目录下的单个认证文件")
	}
	if req.UseSIWC != nil {
		var meta codexMetadata
		_ = json.Unmarshal(file.JSON, &meta)
		if bound, _ := meta.siwcState(); !bound {
			return jsonError(http.StatusBadRequest, "请先在 CPA 的 OAuth 登录中绑定 SIWC")
		}
		doc["use_siwc"], _ = json.Marshal(*req.UseSIWC)
	}
	if req.Disabled != nil {
		doc["disabled"], _ = json.Marshal(*req.Disabled)
	}
	if _, err := hostCall("host.auth.save", map[string]any{"name": name, "json": doc}); err != nil {
		return jsonError(http.StatusBadGateway, "保存认证文件失败："+err.Error())
	}
	return jsonResponse(http.StatusOK, map[string]string{"status": "ok"})
}

type codexMetadata struct {
	PlanType string          `json:"plan_type"`
	IDToken  string          `json:"id_token"`
	UseSIWC  json.RawMessage `json:"use_siwc"`
	SIWC     struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ClientID     string `json:"client_id"`
	} `json:"siwc"`
}

func readCodexMetadata(auth credential) (codexMetadata, error) {
	var file struct {
		JSON *codexMetadata `json:"json"`
	}
	if auth.Source != credentialSourceFile || auth.Provider != "codex" || auth.AuthIndex == "" {
		return codexMetadata{}, fmt.Errorf("无法读取 Codex 认证文件")
	}
	raw, err := hostCall("host.auth.get", map[string]string{"auth_index": auth.AuthIndex})
	if err != nil {
		return codexMetadata{}, fmt.Errorf("读取 Codex 认证文件失败，请刷新后重试")
	}
	if json.Unmarshal(raw, &file) != nil || file.JSON == nil {
		return codexMetadata{}, fmt.Errorf("Codex 认证文件格式无效")
	}
	return *file.JSON, nil
}

func (m codexMetadata) siwcState() (bound, enabled bool) {
	bound = strings.TrimSpace(m.SIWC.AccessToken) != "" && strings.TrimSpace(m.SIWC.RefreshToken) != "" && strings.TrimSpace(m.SIWC.ClientID) != ""
	var value string
	if json.Unmarshal(m.UseSIWC, &enabled) != nil && json.Unmarshal(m.UseSIWC, &value) == nil {
		enabled, _ = strconv.ParseBool(strings.TrimSpace(value))
	}
	return
}

func enrichCodexCredential(auth credential) credential {
	auth.PlanType = strings.TrimSpace(auth.PlanType)
	metadata, err := readCodexMetadata(auth)
	if err != nil {
		return auth
	}
	auth.SIWCBound, auth.UseSIWC = metadata.siwcState()
	if strings.TrimSpace(auth.PlanType) == "" {
		auth.PlanType = metadata.planType()
	}
	return auth
}

func (m codexMetadata) planType() string {
	if plan := strings.TrimSpace(m.PlanType); plan != "" {
		return plan
	}
	parts := strings.Split(m.IDToken, ".")
	if len(parts) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return ""
	}
	// These claims are used for a display label, never for authorization.
	var claims struct {
		Auth struct {
			PlanType string `json:"chatgpt_plan_type"`
		} `json:"https://api.openai.com/auth"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return ""
	}
	return strings.TrimSpace(claims.Auth.PlanType)
}
