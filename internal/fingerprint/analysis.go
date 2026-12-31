package fingerprint

import (
	"cmp"
	"slices"
)

type Reply struct {
	Text    string
	numbers []int
	minimum int
}

func (r Reply) Count() int { return len(r.numbers) }

func (r Reply) Valid() bool { return r.Count() > 0 && r.Count() >= r.minimum }

type Diagnostic struct {
	Index    int  `json:"index"`
	Parsed   int  `json:"parsed_numbers"`
	Minimum  int  `json:"minimum_numbers"`
	Accepted bool `json:"accepted"`
}

type Sequence struct {
	Autocorrelation float64 `json:"autocorrelation"`
	SmallStepShare  float64 `json:"small_step_share"`
	ModelLike       bool    `json:"model_like"`
}

type Candidate struct {
	Model       string   `json:"model"`
	DisplayName string   `json:"display_name"`
	Family      string   `json:"family"`
	FamilyName  string   `json:"family_name"`
	Probability *float64 `json:"probability"`
	Score       float64  `json:"score"`
}

type Attribution struct {
	Decision         string       `json:"decision,omitempty"`
	Prediction       string       `json:"prediction"`
	PredictionName   string       `json:"prediction_name,omitempty"`
	Probability      *float64     `json:"probability"`
	Used             int          `json:"used_outputs"`
	FamilyPrediction string       `json:"family_prediction_name"`
	Sequence         *Sequence    `json:"sequence,omitempty"`
	Replay           *Replay      `json:"replay,omitempty"`
	Results          []Candidate  `json:"results"`
	Diagnostics      []Diagnostic `json:"diagnostics"`
}

func Prepare(text string, expected int) Reply {
	numbers := ParseNumbers(text)
	if len(numbers) > expected {
		numbers = requestedNumbers(numbers, expected)
		text = joinNumbers(numbers)
	}
	return Reply{Text: text, numbers: numbers, minimum: minimumNumbers(expected)}
}

// Analyze returns nil when none of the replies contains enough valid numbers.
func Analyze(replies []Reply) (*Attribution, error) {
	r := &Attribution{}
	scored := make([][]int, len(replies))
	var accepted [][]int
	for i, reply := range replies {
		valid := reply.Valid()
		scored[i] = reply.numbers
		r.Diagnostics = append(r.Diagnostics, Diagnostic{i, reply.Count(), reply.minimum, valid})
		if valid {
			accepted = append(accepted, reply.numbers)
		}
	}
	r.Used = len(accepted)
	if r.Used == 0 {
		return nil, nil
	}
	var exact bool
	r.Replay, exact = sharedDetector.replay.check(scored, r.Diagnostics)
	r.Sequence = sequenceShape(accepted, sharedDetector.rerank != nil)
	if !r.Sequence.ModelLike {
		r.Decision = "not_model"
		return r, nil
	}
	ranking, err := sharedDetector.rankNumbers(accepted)
	if err != nil {
		return nil, err
	}
	var probabilities []float64
	if r.Used == ChallengeCount {
		if !exact {
			probabilities = sharedDetector.calibrate(ranking)
		}
	} else {
		r.Decision = "partial"
	}
	r.Results = make([]Candidate, len(models))
	for i, model := range models {
		r.Results[i] = Candidate{Model: model.ID, DisplayName: model.DisplayName, Family: model.Family, FamilyName: model.FamilyName, Score: ranking[i]}
		if probabilities != nil {
			r.Results[i].Probability = &probabilities[i]
		}
	}
	slices.SortStableFunc(r.Results, func(a, b Candidate) int { return cmp.Compare(b.Score, a.Score) })
	top := r.Results[0]
	r.Prediction, r.PredictionName, r.Probability, r.FamilyPrediction = top.Model, top.DisplayName, top.Probability, top.FamilyName
	return r, nil
}
