package library

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func parseSingleByteRange(hdr string, total int64) (start, end int64, hasRange bool, valid bool) {
	if hdr == "" {
		return 0, total - 1, false, true
	}
	spec, ok := strings.CutPrefix(hdr, "bytes=")
	if !ok {
		return 0, 0, true, false
	}
	loStr, hiStr, ok := strings.Cut(spec, "-")
	if !ok || loStr == "" {
		return 0, 0, true, false
	}
	lo, err := strconv.ParseInt(loStr, 10, 64)
	if err != nil || lo < 0 || lo >= total {
		return 0, 0, true, false
	}
	hi := total - 1
	if hiStr != "" {
		hi, err = strconv.ParseInt(hiStr, 10, 64)
		if err != nil || hi < lo {
			return 0, 0, true, false
		}
		if hi >= total {
			hi = total - 1
		}
	}
	return lo, hi, true, true
}

func writeTruncatedRaw(w http.ResponseWriter, status int, totalLen int64, contentRange string, chunk []byte) bool {
	hj, ok := w.(http.Hijacker)
	if !ok {
		return false
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return false
	}
	defer conn.Close()

	statusText := http.StatusText(status)
	var hdr strings.Builder
	fmt.Fprintf(&hdr, "HTTP/1.1 %d %s\r\n", status, statusText)
	fmt.Fprintf(&hdr, "Content-Length: %d\r\n", totalLen)
	if contentRange != "" {
		fmt.Fprintf(&hdr, "Content-Range: %s\r\n", contentRange)
	}
	hdr.WriteString("Connection: close\r\n\r\n")
	_, _ = rw.WriteString(hdr.String())
	_, _ = rw.Write(chunk)
	_ = rw.Flush()
	return true
}

func assertNoSegmentArtifacts(t *testing.T, dest string) {
	t.Helper()
	if _, err := os.Stat(dest + ".part"); !os.IsNotExist(err) {
		t.Fatalf(".part file survived: %v", err)
	}
	for i := range 8 {
		seg := fmt.Sprintf("%s.seg%d", dest, i)
		if _, err := os.Stat(seg); !os.IsNotExist(err) {
			t.Fatalf("segment file %s survived: %v", seg, err)
		}
	}
}

// TestPBTFetchRangeResumptionAndFaults drives downloadRange, downloadFile, and
// segmentedDownload against deterministic fault-injecting httptest servers
// (mid-stream truncations, 503s, 200-ignoring-Range, 416s, and 0-byte 206
// stalls), asserting byte-exact output and .part/.seg* cleanup.
func TestPBTFetchRangeResumptionAndFaults(t *testing.T) {
	oldBackoff := segmentRetryBackoff
	segmentRetryBackoff = time.Millisecond
	t.Cleanup(func() { segmentRetryBackoff = oldBackoff })

	t.Run("segmentedDownload_randomized_faults", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(0x5345474d, 0x454e5431))

		for trial := range 25 {
			size := 64 + rng.IntN(48*1024)
			payload := make([]byte, size)
			for i := range payload {
				payload[i] = byte(rng.IntN(256))
			}
			sum256 := sha256.Sum256(payload)
			expect := hex.EncodeToString(sum256[:])

			// Deterministic fault schedule shared safely across worker requests.
			var mu sync.Mutex
			srvRNG := rand.New(rand.NewPCG(uint64(trial+1)*0x9e3779b9, 0x7f4a7c15))
			faultsByEnd := make(map[int64]int)

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				start, end, hasRange, valid := parseSingleByteRange(r.Header.Get("Range"), int64(len(payload)))
				if !hasRange || !valid {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				remain := end - start + 1

				mu.Lock()
				used := faultsByEnd[end]
				action := 0 // 0=full 206, 1=503, 2=200-ignoring-range, 3=0-byte 206 stall, 4=partial 206, 5=hijack-truncated 206
				if used < 4 {
					roll := srvRNG.IntN(10)
					if roll < 5 {
						action = 1 + roll
						faultsByEnd[end] = used + 1
					}
				}
				cut := int64(1)
				if remain > 1 {
					cut = 1 + srvRNG.Int64N(remain-1)
				}
				mu.Unlock()

				switch action {
				case 1:
					w.WriteHeader(http.StatusServiceUnavailable)
				case 2:
					// 200 ignoring Range: downloadSegment must reject and retry.
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(payload[:min(len(payload), 64)])
				case 3:
					// 0-byte 206 stall: downloadSegment must detect no progress and retry.
					w.WriteHeader(http.StatusPartialContent)
				case 4:
					// Short 206 body (EOF early): downloadSegment writes prefix, advances offset, resumes.
					if remain > 1 {
						w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, start+cut-1, len(payload)))
						w.WriteHeader(http.StatusPartialContent)
						_, _ = w.Write(payload[start : start+cut])
						return
					}
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(payload[start : end+1])
				case 5:
					// Mid-stream TCP truncation with Content-Length > bytes sent.
					if remain > 1 && writeTruncatedRaw(w, http.StatusPartialContent, remain,
						fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)), payload[start:start+cut]) {
						return
					}
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(payload[start : end+1])
				default:
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
					w.Header().Set("Content-Length", strconv.FormatInt(remain, 10))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(payload[start : end+1])
				}
			}))

			dir := t.TempDir()
			dest := filepath.Join(dir, "blob.bin")
			// Randomly pre-seed partial or oversized segment files to exercise resumption & reset.
			chunk := (int64(size) + 8 - 1) / 8
			for i := range 8 {
				segStart := int64(i) * chunk
				segEnd := min(int64(size)-1, segStart+chunk-1)
				segLen := segEnd - segStart + 1
				if segLen <= 0 {
					continue
				}
				segPath := fmt.Sprintf("%s.seg%d", dest, i)
				switch rng.IntN(4) {
				case 1: // valid partial prefix
					prefix := rng.Int64N(segLen)
					if err := os.WriteFile(segPath, payload[segStart:segStart+prefix], 0o600); err != nil {
						srv.Close()
						t.Fatal(err)
					}
				case 2: // oversized corrupt segment (must be discarded and re-fetched)
					junk := bytes.Repeat([]byte{0xEE}, int(segLen)+17)
					if err := os.WriteFile(segPath, junk, 0o600); err != nil {
						srv.Close()
						t.Fatal(err)
					}
				}
			}

			err := segmentedDownload(context.Background(), srv.Client(), srv.URL, dest, int64(size), "sha256", expect, io.Discard)
			srv.Close()
			if err != nil {
				t.Fatalf("trial %d (size=%d): segmentedDownload failed: %v", trial, size, err)
			}
			got, err := os.ReadFile(dest)
			if err != nil {
				t.Fatalf("trial %d: read dest: %v", trial, err)
			}
			if !bytes.Equal(got, payload) {
				t.Fatalf("trial %d (size=%d): output mismatch (got %d bytes)", trial, size, len(got))
			}
			assertNoSegmentArtifacts(t, dest)
		}
	})

	t.Run("segmentedDownload_small_sizes_1_to_50", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(0x534d414c, 0x4c53495a))
		for size := 1; size <= 50; size++ {
			payload := make([]byte, size)
			for i := range payload {
				payload[i] = byte(rng.IntN(256))
			}
			sum256 := sha256.Sum256(payload)
			expect := hex.EncodeToString(sum256[:])
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				start, end, hasRange, valid := parseSingleByteRange(r.Header.Get("Range"), int64(len(payload)))
				if !hasRange || !valid {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
				w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(payload[start : end+1])
			}))
			dest := filepath.Join(t.TempDir(), "small.bin")
			err := segmentedDownload(context.Background(), srv.Client(), srv.URL, dest, int64(size), "sha256", expect, io.Discard)
			srv.Close()
			if err != nil {
				t.Fatalf("size=%d: segmentedDownload failed: %v", size, err)
			}
			got, err := os.ReadFile(dest)
			if err != nil || !bytes.Equal(got, payload) {
				t.Fatalf("size=%d: output mismatch (err=%v, len=%d)", size, err, len(got))
			}
			assertNoSegmentArtifacts(t, dest)
		}
	})

	t.Run("segmentedDownload_checksum_mismatch_cleans_artifacts", func(t *testing.T) {
		payload := bytes.Repeat([]byte("segment-checksum-test-"), 200)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start, end, _, valid := parseSingleByteRange(r.Header.Get("Range"), int64(len(payload)))
			if !valid {
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(payload[start : end+1])
		}))
		defer srv.Close()

		dest := filepath.Join(t.TempDir(), "bad.bin")
		err := segmentedDownload(context.Background(), srv.Client(), srv.URL, dest, int64(len(payload)), "sha256", strings.Repeat("0", 64), io.Discard)
		if err == nil {
			t.Fatal("segmentedDownload succeeded on wrong checksum")
		}
		assertNoSegmentArtifacts(t, dest)
	})

	t.Run("downloadRange_randomized_matrix", func(t *testing.T) {
		rng := rand.New(rand.NewPCG(0x52414e47, 0x45504254))

		for trial := range 80 {
			size := 32 + rng.IntN(16*1024)
			payload := make([]byte, size)
			for i := range payload {
				payload[i] = byte(rng.IntN(256))
			}
			mode := trial % 5 // 0=206 resume, 1=200 ignoring Range, 2=416 oversized, 3=503, 4=mid-stream truncation then resume
			var truncatedOnce atomic.Bool
			cutPoint := 1 + rng.IntN(size-1)

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				start, end, hasRange, valid := parseSingleByteRange(r.Header.Get("Range"), int64(len(payload)))
				switch mode {
				case 0:
					if !hasRange || !valid {
						w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
						return
					}
					w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(payload[start : end+1])
				case 1:
					// Ignore Range and return full 200 OK.
					w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(payload)
				case 2:
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				case 3:
					w.WriteHeader(http.StatusServiceUnavailable)
				case 4:
					if !truncatedOnce.Swap(true) {
						writeTruncatedRaw(w, http.StatusOK, int64(len(payload)), "", payload[:cutPoint])
						return
					}
					if !hasRange || !valid {
						w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
						return
					}
					w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(payload[start : end+1])
				}
			}))

			part := filepath.Join(t.TempDir(), "file.part")
			switch mode {
			case 0:
				off := int64(1 + rng.IntN(size-1))
				if err := os.WriteFile(part, payload[:off], 0o600); err != nil {
					srv.Close()
					t.Fatal(err)
				}
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err != nil {
					srv.Close()
					t.Fatalf("trial %d (206): %v", trial, err)
				}
				got, _ := os.ReadFile(part)
				if !bytes.Equal(got, payload) {
					srv.Close()
					t.Fatalf("trial %d (206): content mismatch", trial)
				}
			case 1:
				junk := bytes.Repeat([]byte{0xAA}, 1+rng.IntN(size))
				if err := os.WriteFile(part, junk, 0o600); err != nil {
					srv.Close()
					t.Fatal(err)
				}
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err != nil {
					srv.Close()
					t.Fatalf("trial %d (200-ignore-range): %v", trial, err)
				}
				got, _ := os.ReadFile(part)
				if !bytes.Equal(got, payload) {
					srv.Close()
					t.Fatalf("trial %d (200-ignore-range): content mismatch", trial)
				}
			case 2:
				if err := os.WriteFile(part, make([]byte, size+10), 0o600); err != nil {
					srv.Close()
					t.Fatal(err)
				}
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err == nil {
					srv.Close()
					t.Fatalf("trial %d (416): expected error", trial)
				}
				if _, err := os.Stat(part); !os.IsNotExist(err) {
					srv.Close()
					t.Fatalf("trial %d (416): .part not deleted", trial)
				}
			case 3:
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err == nil {
					srv.Close()
					t.Fatalf("trial %d (503): expected error", trial)
				}
			case 4:
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err == nil {
					srv.Close()
					t.Fatalf("trial %d (trunc): expected unexpected EOF", trial)
				}
				info, err := os.Stat(part)
				if err != nil || info.Size() != int64(cutPoint) {
					srv.Close()
					t.Fatalf("trial %d (trunc): part size = %v (err=%v), want %d", trial, info, err, cutPoint)
				}
				if err := fetchRange(context.Background(), srv.Client(), srv.URL, part, rangeOpts{end: -1, maxRetries: 1}); err != nil {
					srv.Close()
					t.Fatalf("trial %d (trunc resume): %v", trial, err)
				}
				got, _ := os.ReadFile(part)
				if !bytes.Equal(got, payload) {
					srv.Close()
					t.Fatalf("trial %d (trunc resume): content mismatch", trial)
				}
			}
			srv.Close()
		}
	})

	// End-to-end downloadFile fault scenarios run in parallel so single-retry
	// 2s backoffs overlap cleanly.
	payload := bytes.Repeat([]byte("lark-download-file-pbt-payload\n"), 256)
	sum256 := sha256.Sum256(payload)
	expect256 := hex.EncodeToString(sum256[:])

	t.Run("downloadFile_end_to_end", func(t *testing.T) {
		t.Run("200_ignores_range", func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(payload)
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "f.bin")
			if err := os.WriteFile(dest+".part", []byte("stale-partial"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := downloadFile(context.Background(), srv.Client(), srv.URL, dest, "sha256", expect256, io.Discard); err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(dest)
			if !bytes.Equal(got, payload) {
				t.Fatal("payload mismatch")
			}
			assertNoSegmentArtifacts(t, dest)
		})

		t.Run("checksum_mismatch_restarts", func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				if calls.Add(1) == 1 {
					corrupt := bytes.Clone(payload)
					corrupt[len(corrupt)/2] ^= 0xFF
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(corrupt)
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(payload)
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "f.bin")
			if err := downloadFile(context.Background(), srv.Client(), srv.URL, dest, "sha256", expect256, io.Discard); err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(dest)
			if !bytes.Equal(got, payload) {
				t.Fatal("payload mismatch after checksum restart")
			}
			assertNoSegmentArtifacts(t, dest)
		})

		t.Run("oversized_part_416_restarts", func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				http.ServeContent(w, r, "f.bin", time.Time{}, bytes.NewReader(payload))
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "f.bin")
			if err := os.WriteFile(dest+".part", make([]byte, len(payload)+128), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := downloadFile(context.Background(), srv.Client(), srv.URL, dest, "sha256", expect256, io.Discard); err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(dest)
			if !bytes.Equal(got, payload) {
				t.Fatal("payload mismatch after 416 restart")
			}
			assertNoSegmentArtifacts(t, dest)
		})

		t.Run("503_then_success", func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				if calls.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(payload)
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "f.bin")
			if err := downloadFile(context.Background(), srv.Client(), srv.URL, dest, "sha256", expect256, io.Discard); err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(dest)
			if !bytes.Equal(got, payload) {
				t.Fatal("payload mismatch after 503 retry")
			}
			assertNoSegmentArtifacts(t, dest)
		})

		t.Run("mid_stream_truncation_resumes", func(t *testing.T) {
			t.Parallel()
			var truncated atomic.Bool
			half := len(payload) / 2
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodHead {
					w.WriteHeader(http.StatusMethodNotAllowed)
					return
				}
				if !truncated.Swap(true) {
					writeTruncatedRaw(w, http.StatusOK, int64(len(payload)), "", payload[:half])
					return
				}
				http.ServeContent(w, r, "f.bin", time.Time{}, bytes.NewReader(payload))
			}))
			defer srv.Close()

			dest := filepath.Join(t.TempDir(), "f.bin")
			if err := downloadFile(context.Background(), srv.Client(), srv.URL, dest, "sha256", expect256, io.Discard); err != nil {
				t.Fatal(err)
			}
			got, _ := os.ReadFile(dest)
			if !bytes.Equal(got, payload) {
				t.Fatal("payload mismatch after truncation resume")
			}
			assertNoSegmentArtifacts(t, dest)
		})
	})
}

// TestPBTWikiPlainTextAndChecksums fuzzes wikiPlainText with nested templates,
// tables, wikilinks, File/Image/Category links, refs, comments, and HTML
// entities, asserting no panics, valid UTF-8, determinism, and markup stripping,
// plus fileHash/recordChecksum/writeChecksums invariants.
func TestPBTWikiPlainTextAndChecksums(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x57494b49, 0x54455854))

	fragments := []string{
		"The quick brown fox jumps over the lazy dog. ",
		"Café naïve résumé 日本語 🦊. ",
		"{{Infobox|title=Test|inner={{cite web|url=https://example.org|nested={{lang|fr|bonjour}}}}}}",
		"{{unclosed template ",
		"}} stray close ",
		"\n{|\n| cell 1 || cell 2\n|-\n| {| nested |}\n|}\n",
		"[[Albert Einstein|Einstein]]",
		"[[Quantum mechanics]]",
		"[[File:Photo.jpg|thumb|A [[link|caption]] inside a file]]",
		"[[Image:Diagram.svg|right]]",
		"[[Category:Physics]]",
		"[[Template:Navbox]]",
		"[[unclosed link",
		"stray ]] close",
		"[https://example.org Example Site]",
		"[http://example.net]",
		"<!-- hidden comment\nacross lines -->",
		"<ref name=\"r1\">Citation body</ref>",
		"<ref name=\"r2\" />",
		"<b>bold</b> and <i>italic</i>",
		"'''Triple bold''' and ''double italic''",
		"&amp; &lt;tag&gt; &quot;quoted&quot; &#8212; &nbsp;",
		"\n== History ==\n",
		"\n=== Early life ===\n",
		"\n* bullet item\n# numbered item\n: indented\n",
		"__TOC__ __NOTOC__",
		"\r\n",
	}

	for trial := range 500 {
		var b strings.Builder
		nFrag := rng.IntN(30)
		for range nFrag {
			b.WriteString(fragments[rng.IntN(len(fragments))])
		}
		if rng.IntN(4) == 0 {
			b.WriteString("\n== References ==\nSecret tail content that should stop.\n")
		}
		in := b.String()

		out1 := wikiPlainText(in)
		out2 := wikiPlainText(in)
		if out1 != out2 {
			t.Fatalf("trial %d: wikiPlainText non-deterministic", trial)
		}
		if !utf8.ValidString(out1) {
			t.Fatalf("trial %d: invalid UTF-8 output", trial)
		}
		for _, forbidden := range []string{"[[", "]]", "<!--", "-->", "'''", "''", "__TOC__", "__NOTOC__"} {
			if strings.Contains(out1, forbidden) {
				t.Fatalf("trial %d: output still contains %q: %q", trial, forbidden, out1)
			}
		}
	}

	// Structured semantic checks on well-formed MediaWiki markup.
	structured := strings.Join([]string{
		"{{Infobox|name={{nested|skip}}}}",
		"{| class=\"wikitable\"",
		"| dropped table cell",
		"|}",
		"[[File:Hero.png|thumb|Ignored caption]]",
		"[[Category:Animals]]",
		"A '''clever''' [[Vulpes|fox]] &amp; a [[hound]] live in [[London]].<ref>Source 1</ref>",
		"== References ==",
		"Must not appear in plain text.",
	}, "\n")
	plain := wikiPlainText(structured)
	for _, want := range []string{"clever", "fox", "&", "hound", "London"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("structured plain text missing %q: %q", want, plain)
		}
	}
	for _, unwanted := range []string{"Infobox", "dropped table cell", "Hero.png", "Category", "Source 1", "Must not appear"} {
		if strings.Contains(plain, unwanted) {
			t.Fatalf("structured plain text leaked %q: %q", unwanted, plain)
		}
	}

	// Fuzz fileHash (sha1 + sha256) and recordChecksum / writeChecksums ordering & cleanup.
	dir := t.TempDir()
	wantSums := make(map[string]string)
	for trial := range 40 {
		data := make([]byte, rng.IntN(4096))
		for i := range data {
			data[i] = byte(rng.IntN(256))
		}
		name := fmt.Sprintf("item-%02d.bin", rng.IntN(15))
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatal(err)
		}
		s1 := sha1.Sum(data)
		s256 := sha256.Sum256(data)
		if got := fileHash(p, "sha1"); got != hex.EncodeToString(s1[:]) {
			t.Fatalf("trial %d: sha1 mismatch", trial)
		}
		got256 := fileHash(p, "sha256")
		if got256 != hex.EncodeToString(s256[:]) {
			t.Fatalf("trial %d: sha256 mismatch", trial)
		}
		if err := recordChecksum(dir, name, got256); err != nil {
			t.Fatalf("trial %d: recordChecksum: %v", trial, err)
		}
		wantSums[name] = got256

		// Verify SHA256SUMS is strictly sorted, matches wantSums, and leaves no .tmp file.
		if _, err := os.Stat(filepath.Join(dir, "SHA256SUMS.tmp")); !os.IsNotExist(err) {
			t.Fatalf("trial %d: SHA256SUMS.tmp survived", trial)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS"))
		if err != nil {
			t.Fatalf("trial %d: read SHA256SUMS: %v", trial, err)
		}
		var names []string
		gotMap := make(map[string]string)
		for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			if line == "" {
				continue
			}
			fields := strings.Fields(line)
			if len(fields) != 2 {
				t.Fatalf("trial %d: malformed checksum line %q", trial, line)
			}
			names = append(names, fields[1])
			gotMap[fields[1]] = fields[0]
		}
		if !slices.IsSorted(names) {
			t.Fatalf("trial %d: SHA256SUMS not sorted: %v", trial, names)
		}
		if len(gotMap) != len(wantSums) {
			t.Fatalf("trial %d: SHA256SUMS entries = %d, want %d", trial, len(gotMap), len(wantSums))
		}
		for k, v := range wantSums {
			if gotMap[k] != v {
				t.Fatalf("trial %d: SHA256SUMS[%s] = %q, want %q", trial, k, gotMap[k], v)
			}
		}
	}
}
