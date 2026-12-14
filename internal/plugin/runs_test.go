package plugin

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestCredentialRunsIndependently(t *testing.T) {
	setupTest(t)
	t.Cleanup(stopRuns)
	hostCall = func(string, any) (json.RawMessage, error) {
		return json.RawMessage(`{"files":[{"id":"shared","provider":"codex"}]}`), nil
	}
	started, stopped := make(chan string, 3), make(chan string, 3)
	auths := []credential{{ID: "shared"}}
	start := func(test string) runSummary {
		t.Helper()
		resp := startCredentialRuns(test, runRequest{Model: "synthetic-model"}, auths, 1, nil, func(ctx context.Context, _ credential, p *progress) {
			started <- p.Test
			<-ctx.Done()
			stopped <- p.Test
		})
		var summary runSummary
		if err := json.Unmarshal(resp.Body, &summary); err != nil || resp.StatusCode != 200 {
			t.Fatalf("start %s: %d %s", test, resp.StatusCode, resp.Body)
		}
		return summary
	}
	receive := func(events <-chan string) string {
		t.Helper()
		select {
		case test := <-events:
			return test
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for run")
			return ""
		}
	}
	if start("fingerprint").Started != 1 || start("candy").Started != 1 || start("fingerprint").Busy != 1 {
		t.Fatal("different tests must start, but the same test must be blocked")
	}
	active := map[string]bool{receive(started): true, receive(started): true}
	if !active["fingerprint"] || !active["candy"] {
		t.Fatalf("started runs: %v", active)
	}
	var state struct{ Credentials []credentialView }
	resp := stateResponse()
	if err := json.Unmarshal(resp.Body, &state); err != nil || len(state.Credentials) != 1 {
		t.Fatalf("unexpected state: %d %s", resp.StatusCode, resp.Body)
	}
	view := state.Credentials[0].Running
	if len(view) != 2 || view["fingerprint"].Total != 1 || view["candy"].Total != 1 {
		t.Fatalf("running state: %v", view)
	}
	cancelResponse([]byte(`{"credential_ids":["shared"],"test":"fingerprint"}`))
	if got := receive(stopped); got != "fingerprint" || start("candy").Busy != 1 {
		t.Fatalf("targeted stop changed the wrong runs: %s", got)
	}
	resp = cancelResponse([]byte(`{"credential_ids":["shared"]}`))
	if got := receive(stopped); got != "candy" {
		t.Fatalf("legacy stop returned %d and stopped %s", resp.StatusCode, got)
	}
}
