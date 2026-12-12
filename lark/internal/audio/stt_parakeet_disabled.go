//go:build !linux || !parakeet

package audio

import (
	"context"
	"errors"
)

type STT struct{}

var errSTTBuild = errors.New("STT requires a Linux bridge built with the parakeet tag")

func OpenSTT(string) (*STT, error) { return nil, errSTTBuild }
func (*STT) Close()                {}
func (*STT) Transcribe(context.Context, []byte) (string, error) {
	return "", errSTTBuild
}
