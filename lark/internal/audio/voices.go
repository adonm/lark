package audio

import "os"

// Voice is one Supertonic 3 speaker. SIDs match the sorted F1..F5, M1..M5
// order inside sherpa-onnx-supertonic-3-tts-int8-2026-05-11/voice.bin.
type Voice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Lang string `json:"lang"`
	SID  int    `json:"-"`
}

const (
	DefaultVoice  = "f2"
	StoryVoice    = "m5"
	GentleVoice   = "f5"
	CalmVoice     = "f1"
	FriendlyVoice = "m4"
)

var Catalog = [...]Voice{
	{DefaultVoice, "Sunny", "en", 1},     // F2: bright, cheerful, lively
	{StoryVoice, "Story", "en", 9},       // M5: warm, soft-spoken storyteller
	{GentleVoice, "Gentle", "en", 4},     // F5: kind, gentle, soothing
	{FriendlyVoice, "Friendly", "en", 8}, // M4: soft, youthful, friendly
	{CalmVoice, "Calm", "en", 0},         // F1: calm, steady, composed
	{"f3", "Clear", "en", 2},             // F3: clear, articulate
	{"f4", "Crisp", "en", 3},             // F4: crisp, confident, expressive
	{"m1", "Lively", "en", 5},            // M1: lively, upbeat
	{"m2", "Deep", "en", 6},              // M2: deep, calm, grounded
	{"m3", "Steady", "en", 7},            // M3: polished, trustworthy
}

// ByID returns the catalog entry for id, or the default voice when unknown.
func ByID(id string) Voice {
	for _, voice := range Catalog {
		if voice.ID == id {
			return voice
		}
	}
	return Voice{}
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
