package pixel

import "testing"

func BenchmarkRenderPixelHome(b *testing.B) {
	poses := PlaceholderPoses()
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		b.Run(specName(spec), func(b *testing.B) {
			b.ReportAllocs()
			for range b.N {
				_, _, _ = RenderHomeWithHits(spec, nil, poses[0], GradeDay, "recording", "")
			}
		})
	}
}

func BenchmarkRenderPixelMenu(b *testing.B) {
	th := DefaultTheme()
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		b.Run(specName(spec), func(b *testing.B) {
			b.ReportAllocs()
			for range b.N {
				_, _, _ = RenderMenuWithHits(spec, 0, th)
			}
		})
	}
}

func BenchmarkRenderPixelHomeRecycled(b *testing.B) {
	poses := PlaceholderPoses()
	for _, spec := range []Spec{SpecVoCat, SpecBox3} {
		b.Run(specName(spec), func(b *testing.B) {
			b.ReportAllocs()
			for range b.N {
				img, _, _ := RenderHomeWithHits(spec, nil, poses[0], GradeDay, "recording", "")
				ReleaseImage(img)
			}
		})
	}
}
