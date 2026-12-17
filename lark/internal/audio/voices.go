package audio

import "os"

// Voice is one OpenCode Console Grok TTS speaker.
type Voice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Lang string `json:"lang"`
}

const DefaultVoice = "eve"

var Catalog = [...]Voice{
	{DefaultVoice, "Eve", "en"}, // energetic, upbeat (British)
	{"orion", "Orion", "en"},    // rich, cinematic (audiobooks)
	{"ara", "Ara", "en"},        // warm, friendly
	{"rex", "Rex", "en"},        // confident, clear
	{"sal", "Sal", "en"},        // smooth, balanced
	{"leo", "Leo", "en"},        // deep, authoritative (British)
	{"luna", "Luna", "en"},      // gentle, soothing
	{"cosmo", "Cosmo", "en"},    // bright, curious
	{"rigel", "Rigel", "en"},    // calm, precise (Australian)
	{"sirius", "Sirius", "en"},  // playful, quick-witted
}

// ByID returns the catalog entry for id, or the zero Voice when unknown.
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
