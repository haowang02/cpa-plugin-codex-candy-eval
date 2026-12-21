package fingerprint

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"math/rand"
)

//go:embed data/shared_detector.bin
var detectorFile []byte

//go:embed data/models.json
var detectorModelsJSON []byte

//go:embed data/LICENSE
var License string

var Revision = fmt.Sprintf("sha256:%x", sha256.Sum256(detectorFile))

const ChallengeCount = 3

type Challenge struct {
	Instructions  string `json:"instructions,omitempty"`
	Prompt        string `json:"prompt"`
	ExpectedCount int    `json:"expected_count"`
}

//go:embed data/enrollment-suite.json
var suiteJSON []byte

var suite = func() []Challenge {
	var entries []struct {
		System        string `json:"system"`
		UserPrefix    string `json:"user_prefix"`
		Prompt        string `json:"prompt"`
		ExpectedCount int    `json:"expected_count"`
	}
	decodeJSON(suiteJSON, &entries)
	challenges := make([]Challenge, len(entries))
	for i, entry := range entries {
		prompt := entry.Prompt
		if entry.UserPrefix != "" {
			prompt = entry.UserPrefix + "\n\nFinal task:\n" + prompt
		}
		challenges[i] = Challenge{entry.System, prompt, entry.ExpectedCount}
	}
	return challenges
}()

func Challenges() [ChallengeCount]Challenge {
	var challenges [ChallengeCount]Challenge
	for i, index := range rand.Perm(len(suite))[:ChallengeCount] {
		challenges[i] = suite[index]
	}
	return challenges
}

type detectorModel struct {
	ID            string `json:"id"`
	DisplayName   string `json:"display_name"`
	Family        string `json:"family"`
	FamilyName    string `json:"family_name"`
	ResponseCount int    `json:"response_count"`
}

// Keep the decoded reference features and shortlist fit across evaluations.
var sharedDetector, models = loadDetector()

func loadDetector() (*detector, []detectorModel) {
	d, err := decodeDetector(detectorFile)
	if err != nil {
		panic(fmt.Errorf("dubias: %w", err))
	}
	var bank struct {
		BuiltAt string          `json:"built_at"`
		Models  []detectorModel `json:"models"`
	}
	decodeJSON(detectorModelsJSON, &bank)
	if d.schema != "shared-detector-v2" || bank.BuiltAt != d.bankBuiltAt ||
		len(bank.Models) != len(d.modelIDs) || len(bank.Models) != len(d.responseCounts) {
		panic("dubias: reference bank does not match the detector")
	}
	for i, m := range bank.Models {
		if m.ID != d.modelIDs[i] || float64(m.ResponseCount) != d.responseCounts[i] {
			panic("dubias: reference bank does not match the detector")
		}
	}
	return d, bank.Models
}

func decodeJSON(src []byte, target any) {
	if err := json.Unmarshal(src, target); err != nil {
		panic(fmt.Errorf("dubias: %w", err))
	}
}
