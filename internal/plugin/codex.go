package plugin

import (
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

// A Codex turn is the first request of a new codex-tui 0.180.0 thread on Responses Lite.
// data/codex_context.json holds that client's tools, base instructions and turn context, taken from a
// gpt-6.3-astra request captured on Linux with the machine's paths replaced by /home/user/workspace.
const (
	codexUserAgent   = "codex-tui/0.180.0 (Debian 13.0.0; x86_64) xterm-ghostty (codex-tui; 0.180.0)"
	codexEnvironment = `<environment_context>
  <cwd>/home/user/workspace</cwd>
  <shell>bash</shell>
  <current_date>%s</current_date>
  <timezone>Etc/UTC</timezone>
  <filesystem><workspace_roots><root>/home/user/workspace</root></workspace_roots><permission_profile type="managed"><file_system type="restricted"><entry access="read"><special>:root</special></entry><entry access="write"><path>/home/user/workspace</path></entry><entry access="write"><special>:slash_tmp</special></entry><entry access="write"><special>:tmpdir</special></entry><entry access="read"><path>/home/user/workspace/.git</path></entry><entry access="read"><path>/home/user/workspace/.agents</path></entry><entry access="read"><path>/home/user/workspace/.codex</path></entry><entry access="read"><path>/home/user/workspace/.aws</path></entry></file_system></permission_profile></filesystem>
</environment_context>`
)

// codexPart is one content part of a message with the kind and provenance Codex reports for it.
type codexPart struct {
	Kind       string          `json:"kind"`
	Provenance json.RawMessage `json:"provenance"`
	codexContent
}

var (
	harnessProvenance     = json.RawMessage(`{"type":"harness","hook":false}`)
	instructionProvenance = json.RawMessage(`{"type":"developer_instructions","from_additional_requirements":false}`)
	userProvenance        = json.RawMessage(`{"type":"user"}`)
)

func textPart(kind string, provenance json.RawMessage, text string) codexPart {
	return codexPart{kind, provenance, codexContent{Type: "input_text", Text: text}}
}

//go:embed data/codex_context.json
var codexContextJSON []byte

var codexContext = mustDecode[struct {
	Tools json.RawMessage `json:"tools"`
	// Messages starts with the base instructions, which the turn context follows.
	Messages []struct {
		Role    string      `json:"role"`
		Content []codexPart `json:"content"`
	} `json:"messages"`
}](codexContextJSON)

type codexItem struct {
	Type     string             `json:"type"`
	ID       string             `json:"id"`
	Role     string             `json:"role"`
	Tools    json.RawMessage    `json:"tools,omitempty"`
	Content  []codexContent     `json:"content,omitempty"`
	Metadata *codexItemMetadata `json:"internal_chat_message_metadata_passthrough,omitempty"`
}

type codexContent struct {
	Type       string      `json:"type"`
	Text       string      `json:"text,omitempty"`
	AudioURL   string      `json:"audio_url,omitempty"`
	InputAudio *inputAudio `json:"input_audio,omitempty"`
}

type inputAudio struct {
	Data   string `json:"data"`
	Format string `json:"format"`
}

type codexItemMetadata struct {
	TurnID              string              `json:"turn_id"`
	CreateTime          float64             `json:"create_time"`
	ContentItemKinds    []string            `json:"content_item_kinds"`
	ContentItemMetadata []codexPartMetadata `json:"content_item_metadata"`
}

type codexPartMetadata struct {
	Provenance json.RawMessage `json:"provenance"`
}

type codexReasoning struct {
	Effort  string `json:"effort,omitempty"`
	Summary string `json:"summary"`
	Context string `json:"context"`
}

type codexClientMetadata struct {
	ThreadID       string `json:"thread_id"`
	WindowID       string `json:"x-codex-window-id"`
	TurnID         string `json:"turn_id"`
	RootTurnID     string `json:"root_turn_id"`
	TurnMetadata   string `json:"x-codex-turn-metadata"`
	InstallationID string `json:"x-codex-installation-id"`
	SessionID      string `json:"session_id"`
	Originator     string `json:"originator"`
}

type codexRequest struct {
	Model             string              `json:"model"`
	Stream            bool                `json:"stream"`
	Input             []codexItem         `json:"input"`
	ToolChoice        string              `json:"tool_choice"`
	ParallelToolCalls bool                `json:"parallel_tool_calls"`
	Reasoning         codexReasoning      `json:"reasoning"`
	Store             bool                `json:"store"`
	StreamOptions     map[string]string   `json:"stream_options"`
	Include           []string            `json:"include"`
	PromptCacheKey    string              `json:"prompt_cache_key"`
	Text              map[string]string   `json:"text"`
	ClientMetadata    codexClientMetadata `json:"client_metadata"`
}

type codexTurnMetadata struct {
	InstallationID             string `json:"installation_id"`
	SessionID                  string `json:"session_id"`
	ThreadID                   string `json:"thread_id"`
	AgentName                  string `json:"agent_name"`
	TurnID                     string `json:"turn_id"`
	WindowID                   string `json:"window_id"`
	WindowNumber               int    `json:"window_number"`
	ContextWindowID            string `json:"context_window_id"`
	RequestKind                string `json:"request_kind"`
	HistoryInitialization      string `json:"history_initialization"`
	RootTurnID                 string `json:"root_turn_id"`
	ThreadSource               string `json:"thread_source"`
	TurnTrigger                string `json:"turn_trigger"`
	Sandbox                    string `json:"sandbox"`
	SandboxMode                string `json:"sandbox_mode"`
	AutoReviewEnabled          bool   `json:"auto_review_enabled"`
	NodeReplAutoReviewRequired bool   `json:"node_repl_auto_review_required"`
	NodeReplDisabled           bool   `json:"node_repl_disabled"`
	TurnStartedAtUnixMS        int64  `json:"turn_started_at_unix_ms"`
	AnalyticsEnabled           bool   `json:"analytics_enabled"`
	Model                      string `json:"model"`
	ReasoningEffort            string `json:"reasoning_effort,omitempty"`
	WorkspaceKind              string `json:"workspace_kind"`
}

// codexTurn returns the request and headers of a new Codex thread whose first user message is user.
// An empty effort leaves the reasoning effort to CPA and the upstream default. Non-empty instructions
// are sent as Codex sends its developer_instructions setting: first in the message after the base instructions.
func codexTurn(authID, model, effort, instructions string, user ...codexPart) (codexRequest, http.Header) {
	now := time.Now()
	threadID, turnID := uuidV7().String(), uuidV7().String()
	windowID := threadID + ":0"
	// Each credential acts as its own Codex installation, stable across restarts.
	installation := sha256.Sum256([]byte("codex-installation:" + authID))
	installationID := newUUID(installation[:], 4).String()
	metadata, _ := json.Marshal(codexTurnMetadata{
		InstallationID: installationID, SessionID: threadID, ThreadID: threadID, AgentName: "/root",
		TurnID: turnID, WindowID: windowID, ContextWindowID: uuidV7().String(), RequestKind: "turn",
		HistoryInitialization: "new", RootTurnID: turnID, ThreadSource: "user", TurnTrigger: "user",
		Sandbox: "seccomp", SandboxMode: "workspace-write", AutoReviewEnabled: true, NodeReplAutoReviewRequired: true,
		TurnStartedAtUnixMS: now.UnixMilli(), AnalyticsEnabled: true, Model: model, ReasoningEffort: effort,
		WorkspaceKind: "projectless",
	})
	created := float64(now.UnixMicro()) / 1e6
	input := []codexItem{{Type: "additional_tools", ID: "at_" + uuidV7().String(), Role: "developer", Tools: codexContext.Tools}}
	for i, message := range codexContext.Messages {
		parts := message.Content
		if i == 1 && instructions != "" {
			parts = append([]codexPart{textPart("generic.developer_instructions", instructionProvenance, instructions)}, parts...)
		}
		input = append(input, codexMessage(message.Role, turnID, created, parts...))
	}
	input = append(input,
		codexMessage("user", turnID, created,
			textPart("environments.environment_context", harnessProvenance, fmt.Sprintf(codexEnvironment, now.UTC().Format(time.DateOnly)))),
		codexMessage("user", turnID, created, user...),
	)
	request := codexRequest{
		Model: model, Input: input, ToolChoice: "auto", Reasoning: codexReasoning{effort, "auto", "all_turns"},
		Stream: true, StreamOptions: map[string]string{"reasoning_summary_delivery": "sequential_cutoff"}, Include: []string{"reasoning.encrypted_content"}, PromptCacheKey: threadID,
		Text: map[string]string{"verbosity": "low"},
		ClientMetadata: codexClientMetadata{
			ThreadID: threadID, WindowID: windowID, TurnID: turnID, RootTurnID: turnID,
			TurnMetadata: string(metadata), InstallationID: installationID, SessionID: threadID, Originator: "codex-tui",
		},
	}
	headers := http.Header{
		"Accept":                                 {"text/event-stream"},
		"Content-Type":                           {"application/json"},
		"Originator":                             {"codex-tui"},
		"User-Agent":                             {codexUserAgent},
		"Session-Id":                             {threadID},
		"Thread-Id":                              {threadID},
		"X-Client-Request-Id":                    {threadID},
		"X-Codex-Window-Id":                      {windowID},
		"X-Codex-Turn-Metadata":                  {string(metadata)},
		"X-Codex-Beta-Features":                  {"remote_compaction_v2"},
		"X-Codex-Exclude":                        {"tools,usage.attribution"},
		"X-Codex-Exclude-Stream-Fields":          {"delta.sequence_number,reasoning.added.encrypted_content"},
		"X-Openai-Internal-Codex-Responses-Lite": {"true"},
	}
	return request, headers
}

func codexMessage(role, turnID string, created float64, parts ...codexPart) codexItem {
	metadata := &codexItemMetadata{TurnID: turnID, CreateTime: created}
	item := codexItem{Type: "message", ID: "msg_" + uuidV7().String(), Role: role, Metadata: metadata}
	for _, part := range parts {
		item.Content = append(item.Content, part.codexContent)
		metadata.ContentItemKinds = append(metadata.ContentItemKinds, part.Kind)
		metadata.ContentItemMetadata = append(metadata.ContentItemMetadata, codexPartMetadata{part.Provenance})
	}
	return item
}

type uuid [16]byte

func newUUID(b []byte, version byte) (id uuid) {
	copy(id[:], b)
	id[6] = id[6]&0x0f | version<<4
	id[8] = id[8]&0x3f | 0x80
	return id
}

func uuidV7() uuid {
	var b [16]byte
	binary.BigEndian.PutUint64(b[:], uint64(time.Now().UnixMilli())<<16)
	_, _ = rand.Read(b[6:])
	return newUUID(b[:], 7)
}

func (id uuid) String() string {
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}
