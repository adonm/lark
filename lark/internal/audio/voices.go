package audio

import "os"

// Voice is one local Gradium Phonon TTS speaker.
type Voice struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Lang string `json:"lang"`
}

const DefaultVoice = "juniper"

var Catalog = [...]Voice{
	{DefaultVoice, "Juniper", "en"}, // warm, cheerful, resonant
	{"sterling", "Sterling", "en"},  // warm, theatrical (stories)
	{"imogen", "Imogen", "en"},      // bubbly, friendly (British)
	{"zoey", "Zoey", "en"},          // playful, upbeat
	{"pippa", "Pippa", "en"},        // confident, upbeat (British)
	{"toby", "Toby", "en"},          // sparky, attentive (British)
	{"marlowe", "Marlowe", "en"},    // bubbly, warm young
	{"hadley", "Hadley", "en"},      // settled, genuinely kind
	{"miles", "Miles", "en"},        // resonant, dynamic range
	{"everly", "Everly", "en"},      // soft-edged, gentle, relaxed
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
