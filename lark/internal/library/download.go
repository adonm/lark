package library

import (
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

var segmentRetryBackoff = 2 * time.Second

func httpDo(ctx context.Context, client *http.Client, method, url, rangeHdr string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	if rangeHdr != "" {
		req.Header.Set("Range", rangeHdr)
	}
	return client.Do(req)
}

func logProgress(out io.Writer, name string, pos, total, delta int64, started time.Time) {
	rate := float64(delta) / max(0.001, time.Since(started).Seconds()) / 1e6
	if total > 0 {
		libraryLog(out, "%s: %s/%s (%.1f%%, %.1f MB/s)", name, humanBytes(pos), humanBytes(total), 100*float64(pos)/float64(total), rate)
	} else {
		libraryLog(out, "%s: %s (%.1f MB/s)", name, humanBytes(pos), rate)
	}
}

type rangeOpts struct {
	start, end int64 // inclusive range; end < 0 for open-ended ("bytes=offset-")
	maxRetries int   // total attempts on failure (<=1 means single attempt)
	require206 bool  // require HTTP 206 Partial Content (fixed segments)
	onBytes    func(pos, delta, total int64)
}

// fetchRange downloads a byte range (or full file when end < 0) to dest with
// resumption, bounded retry backoff, and 0-byte stall detection.
func fetchRange(ctx context.Context, client *http.Client, url, dest string, opts rangeOpts) error {
	maxAttempts := max(1, opts.maxRetries)
	offset := opts.start
	if info, err := os.Stat(dest); err == nil {
		if opts.end >= 0 && info.Size() > opts.end-opts.start+1 {
			_ = os.Remove(dest)
		} else {
			offset = opts.start + info.Size()
		}
	}
	if opts.end >= 0 && offset > opts.end {
		return nil
	}
	buf := make([]byte, 1<<20)
	attempts := 0
	retry := func(cause error) error {
		attempts++
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if attempts >= maxAttempts {
			return cause
		}
		timer := time.NewTimer(time.Duration(attempts) * segmentRetryBackoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
			return nil
		}
	}
	for {
		var rangeHdr string
		if opts.end >= 0 {
			rangeHdr = fmt.Sprintf("bytes=%d-%d", offset, opts.end)
		} else if offset > 0 {
			rangeHdr = fmt.Sprintf("bytes=%d-", offset)
		}
		res, err := httpDo(ctx, client, http.MethodGet, url, rangeHdr)
		if err != nil {
			if err = retry(err); err != nil {
				return err
			}
			continue
		}
		if !opts.require206 && res.StatusCode == http.StatusNotFound {
			res.Body.Close()
			return fmt.Errorf("not available")
		}
		if !opts.require206 && res.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			res.Body.Close()
			_ = os.Remove(dest)
			offset = opts.start
			if err = retry(fmt.Errorf("%s: range rejected; restarting", url)); err != nil {
				return err
			}
			continue
		}
		if res.StatusCode != http.StatusPartialContent && (opts.require206 || res.StatusCode != http.StatusOK) {
			res.Body.Close()
			if err = retry(fmt.Errorf("%s: HTTP %d", filepath.Base(dest), res.StatusCode)); err != nil {
				return err
			}
			continue
		}
		if res.StatusCode == http.StatusOK {
			offset = opts.start
		}
		flags := os.O_CREATE | os.O_WRONLY | os.O_APPEND
		if offset == opts.start {
			flags = os.O_CREATE | os.O_WRONLY | os.O_TRUNC
		}
		file, err := os.OpenFile(dest, flags, 0o600)
		if err != nil {
			res.Body.Close()
			return err
		}
		total := res.ContentLength
		if total > 0 {
			total += offset
		}
		var progress int64
		var readErr error
		for opts.end < 0 || offset <= opts.end {
			chunk := buf
			if opts.end >= 0 && int64(len(chunk)) > opts.end-offset+1 {
				chunk = buf[:opts.end-offset+1]
			}
			n, rerr := res.Body.Read(chunk)
			if n > 0 {
				if _, werr := file.Write(chunk[:n]); werr != nil {
					file.Close()
					res.Body.Close()
					return werr
				}
				offset += int64(n)
				progress += int64(n)
				if opts.onBytes != nil {
					opts.onBytes(offset, int64(n), total)
				}
			}
			if rerr != nil {
				if rerr != io.EOF {
					readErr = rerr
				}
				break
			}
		}
		res.Body.Close()
		if progress > 0 {
			attempts = 0
		}
		if readErr != nil {
			file.Close()
			if err = retry(readErr); err != nil {
				return err
			}
			continue
		}
		if opts.end < 0 || offset > opts.end {
			return errors.Join(file.Sync(), file.Close())
		}
		file.Close()
		if progress == 0 {
			if err = retry(fmt.Errorf("segment %s: stalled 206 at offset %d", filepath.Base(dest), offset)); err != nil {
				return err
			}
		}
	}
}

// downloadFile resumes a partial destination and verifies it. The expected
// checksum is the hex digest of hashName ("sha1" or "sha256"); empty skips it.
func downloadFile(ctx context.Context, client *http.Client, url, dest, hashName, expect string, out io.Writer) error {
	lock, err := os.OpenFile(dest+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("%s: another download is already running", filepath.Base(dest))
	}
	part := dest + ".part"
	if size, ok := probeDownloadSize(ctx, client, url); ok && size >= 256<<20 {
		return segmentedDownload(ctx, client, url, dest, size, hashName, expect, out)
	}
	if _, err := os.Stat(part); err != nil {
		if _, err := os.Stat(dest); err == nil {
			if expect == "" || fileHash(dest, hashName) == expect {
				return nil
			}
			_ = os.Rename(dest, part)
		}
	}
	started, last := time.Now(), time.Now()
	var sessionBytes int64
	onBytes := func(pos, delta, total int64) {
		sessionBytes += delta
		if time.Since(last) >= 10*time.Second {
			last = time.Now()
			logProgress(out, filepath.Base(part), pos, total, sessionBytes, started)
		}
	}
	for round := range 2 {
		if err := fetchRange(ctx, client, url, part, rangeOpts{end: -1, maxRetries: 8, onBytes: onBytes}); err != nil {
			return err
		}
		if expect == "" {
			return os.Rename(part, dest)
		}
		if got := fileHash(part, hashName); got == expect {
			return os.Rename(part, dest)
		} else if round == 0 {
			libraryLog(out, "%s: checksum mismatch, restarting (%s)", filepath.Base(dest), got)
			_ = os.Remove(part)
		}
	}
	return fmt.Errorf("%s: checksum mismatch", filepath.Base(dest))
}

func probeDownloadSize(ctx context.Context, client *http.Client, url string) (int64, bool) {
	res, err := httpDo(ctx, client, http.MethodHead, url, "")
	if err != nil {
		return 0, false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength <= 0 || res.Header.Get("Accept-Ranges") != "bytes" {
		return 0, false
	}
	return res.ContentLength, true
}

// segmentedDownload fetches a file in parallel byte ranges. Each segment
// resumes from its own partial file, so interrupted runs make progress.
func segmentedDownload(ctx context.Context, client *http.Client, url, dest string, size int64, hashName, expect string, out io.Writer) error {
	const maxChunks, workers = 8, 3
	type segment struct {
		path       string
		start, end int64
	}
	part := dest + ".part"
	chunk := max(int64(1), (size+maxChunks-1)/maxChunks)
	var segs []segment
	var written atomic.Int64
	for i := range maxChunks {
		start := int64(i) * chunk
		if start >= size {
			break
		}
		path := fmt.Sprintf("%s.seg%d", dest, i)
		segs = append(segs, segment{path: path, start: start, end: min(size-1, start+chunk-1)})
		written.Add(fileSize(path))
	}
	base, started := written.Load(), time.Now()
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(10 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				n := written.Load()
				logProgress(out, filepath.Base(part), n, size, n-base, started)
			case <-stop:
				return
			}
		}
	}()
	segCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var errOnce sync.Once
	var firstErr error
	ch := make(chan segment, len(segs))
	for _, s := range segs {
		ch <- s
	}
	close(ch)
	var wg sync.WaitGroup
	for range min(workers, max(1, len(segs))) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for s := range ch {
				err := fetchRange(segCtx, client, url, s.path, rangeOpts{
					start: s.start, end: s.end, maxRetries: 8, require206: true,
					onBytes: func(_, delta, _ int64) { written.Add(delta) },
				})
				if err != nil {
					errOnce.Do(func() { firstErr = err; cancel() })
					return
				}
			}
		}()
	}
	wg.Wait()
	close(stop)
	<-done
	if firstErr != nil {
		return firstErr
	}
	outFile, err := os.OpenFile(part, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	for _, s := range segs {
		seg, err := os.Open(s.path)
		if err != nil {
			outFile.Close()
			return err
		}
		_, copyErr := io.Copy(outFile, seg)
		seg.Close()
		if copyErr != nil {
			outFile.Close()
			return copyErr
		}
	}
	if err := errors.Join(outFile.Sync(), outFile.Close()); err != nil {
		return err
	}
	for _, s := range segs {
		_ = os.Remove(s.path)
	}
	if expect != "" && fileHash(part, hashName) != expect {
		_ = os.Remove(part)
		return fmt.Errorf("%s: checksum mismatch", filepath.Base(dest))
	}
	return os.Rename(part, dest)
}

func fileHash(path, name string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	h := sha1.New()
	if name == "sha256" {
		h = sha256.New()
	}
	if _, err := io.Copy(h, file); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for n/div >= unit && exp < 5 {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}

func wikiSlug(wiki string) string {
	if wiki == "simple" {
		return "simplewiki"
	}
	return wiki
}

func wikiDumpName(wiki string) string { return wikiSlug(wiki) + "-latest-pages-articles.xml.bz2" }

func downloadWikipedia(ctx context.Context, dir, wiki string, out io.Writer) error {
	name := wikiDumpName(wiki)
	dest := filepath.Join(dir, "raw", name)
	sums, err := fetchWikiSHA1(ctx, wikiSlug(wiki))
	if err != nil {
		return err
	}
	expect, ok := sums[name]
	if !ok {
		for key, sum := range sums {
			if strings.HasSuffix(key, "-pages-articles.xml.bz2") {
				expect, ok = sum, true
				break
			}
		}
	}
	if !ok {
		return fmt.Errorf("%s: checksum not published", name)
	}
	if fileHash(dest, "sha1") == expect {
		libraryLog(out, "%s already verified", name)
		return nil
	}
	libraryLog(out, "downloading %s", name)
	client := &http.Client{Transport: &http.Transport{
		ResponseHeaderTimeout: 60 * time.Second, MaxIdleConnsPerHost: 4, IdleConnTimeout: 90 * time.Second,
	}}
	if err := downloadFile(ctx, client, wikiDumpsBase+"/"+wikiSlug(wiki)+"/latest/"+name, dest, "sha1", expect, out); err != nil {
		return err
	}
	libraryLog(out, "%s verified (%s)", name, humanBytes(fileSize(dest)))
	return recordChecksum(dir, name, fileHash(dest, "sha256"))
}

func fetchWikiSHA1(ctx context.Context, wiki string) (map[string]string, error) {
	url := wikiDumpsBase + "/" + wiki + "/latest/" + wiki + "-latest-sha1sums.txt"
	res, err := httpDo(ctx, http.DefaultClient, http.MethodGet, url, "")
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: HTTP %d", url, res.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if fields := strings.Fields(line); len(fields) == 2 {
			out[strings.TrimPrefix(fields[1], "*")] = fields[0]
		}
	}
	return out, nil
}

func fileSize(path string) int64 {
	if info, err := os.Stat(path); err == nil {
		return info.Size()
	}
	return 0
}

func recordChecksum(dir, name, sum string) error {
	if sum == "" {
		return nil
	}
	path := filepath.Join(dir, "SHA256SUMS")
	lines := map[string]string{}
	if raw, err := os.ReadFile(path); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if fields := strings.Fields(line); len(fields) == 2 {
				lines[fields[1]] = fields[0]
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	lines[name] = sum
	return writeChecksums(path, lines)
}

func writeChecksums(path string, lines map[string]string) error {
	names := make([]string, 0, len(lines))
	for name := range lines {
		names = append(names, name)
	}
	slices.Sort(names)
	var b strings.Builder
	for _, name := range names {
		fmt.Fprintf(&b, "%s  %s\n", lines[name], name)
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

type gutenbergRecord struct {
	ID     int64  `json:"id"`
	Title  string `json:"title"`
	Author string `json:"author"`
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

func downloadGutenberg(ctx context.Context, dir string, limit, jobs int, out io.Writer) error {
	if jobs < 1 || jobs > 32 {
		jobs = 8
	}
	if limit < 1 {
		limit = 3000
	}
	catalog, err := loadGutenbergCatalog(ctx, dir, out)
	if err != nil {
		return err
	}
	ids, err := pinnedGutenbergIDs()
	if err != nil {
		return err
	}
	if len(ids) == 0 {
		ids = selectGutenbergIDs(catalog, limit)
	}
	ids = ids[:min(limit, len(ids))]
	manifestPath := filepath.Join(dir, "raw", "gutenberg.jsonl")
	records := map[int64]gutenbergRecord{}
	if raw, err := os.ReadFile(manifestPath); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			var rec gutenbergRecord
			if json.Unmarshal([]byte(line), &rec) == nil && rec.ID != 0 {
				records[rec.ID] = rec
			}
		}
	}
	libraryLog(out, "gutenberg: %d selected titles, %d already recorded", len(ids), len(records))
	var mu sync.Mutex
	var errs []error
	jobsCh := make(chan int64)
	var wg sync.WaitGroup
	for range jobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			client := &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 2, ResponseHeaderTimeout: 30 * time.Second}}
			for id := range jobsCh {
				mu.Lock()
				rec, ok := records[id]
				mu.Unlock()
				path := filepath.Join(dir, "books", fmt.Sprintf("%05d.txt", id))
				if ok && rec.SHA256 != "" && fileHash(path, "sha256") == rec.SHA256 {
					continue
				}
				meta, exists := catalog[id]
				if !exists {
					continue
				}
				url := fmt.Sprintf("%s/cache/epub/%d/pg%d.txt", gutenbergBase, id, id)
				dest := path + ".part"
				if err := fetchRange(ctx, client, url, dest, rangeOpts{end: -1, maxRetries: 6}); err != nil {
					libraryLog(out, "gutenberg %d: %v", id, err)
					_ = os.Remove(dest)
					continue
				}
				if os.Rename(dest, path) != nil {
					continue
				}
				rec = gutenbergRecord{ID: id, Title: meta.title, Author: meta.author, Path: path, SHA256: fileHash(path, "sha256")}
				mu.Lock()
				records[id] = rec
				if err := appendLine(manifestPath, rec); err != nil {
					errs = append(errs, err)
				}
				mu.Unlock()
				libraryLog(out, "gutenberg %d: %s", id, meta.title)
			}
		}()
	}
	for _, id := range ids {
		jobsCh <- id
	}
	close(jobsCh)
	wg.Wait()
	sums := map[string]string{}
	for _, rec := range records {
		if rec.SHA256 != "" {
			sums[filepath.Base(rec.Path)] = rec.SHA256
		}
	}
	if err := writeChecksums(filepath.Join(dir, "books", "SHA256SUMS"), sums); err != nil {
		errs = append(errs, err)
	}
	libraryLog(out, "gutenberg: %d files recorded", len(records))
	return errors.Join(errs...)
}

func appendLine(path string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	_, werr := file.Write(append(raw, '\n'))
	return errors.Join(werr, file.Close())
}

type gutenbergMeta struct{ title, author string }

func loadGutenbergCatalog(ctx context.Context, dir string, out io.Writer) (map[int64]gutenbergMeta, error) {
	path := filepath.Join(dir, "raw", "pg_catalog.csv.gz")
	if _, err := os.Stat(path); err != nil {
		libraryLog(out, "fetching Gutenberg catalog")
		if err := fetchRange(ctx, &http.Client{Timeout: 300 * time.Second},
			gutenbergBase+"/cache/epub/feeds/pg_catalog.csv.gz", path+".part", rangeOpts{end: -1, maxRetries: 6}); err != nil {
			return nil, err
		}
		if err := os.Rename(path+".part", path); err != nil {
			return nil, err
		}
		if err := recordChecksum(dir, "pg_catalog.csv.gz", fileHash(path, "sha256")); err != nil {
			return nil, err
		}
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	gz, err := gzip.NewReader(file)
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	rows, err := csv.NewReader(gz).ReadAll()
	if err != nil || len(rows) == 0 {
		return map[int64]gutenbergMeta{}, err
	}
	head := map[string]int{}
	for i, name := range rows[0] {
		head[name] = i
	}
	textCol, okText := head["Text#"]
	titleCol, okTitle := head["Title"]
	if !okText || !okTitle {
		return nil, errors.New("gutenberg catalog missing required columns")
	}
	cell := func(row []string, name string) (string, bool) {
		i, ok := head[name]
		if !ok || i >= len(row) {
			return "", false
		}
		return row[i], true
	}
	catalog := map[int64]gutenbergMeta{}
	for _, row := range rows[1:] {
		if textCol >= len(row) || titleCol >= len(row) {
			continue
		}
		id, err := strconv.ParseInt(row[textCol], 10, 64)
		if err != nil {
			continue
		}
		if typ, ok := cell(row, "Type"); ok && typ != "Text" {
			continue
		}
		if lang, ok := cell(row, "Language"); ok && !strings.Contains(lang, "en") {
			continue
		}
		author, _ := cell(row, "Authors")
		catalog[id] = gutenbergMeta{title: strings.TrimSpace(row[titleCol]), author: strings.TrimSpace(author)}
	}
	return catalog, nil
}

func pinnedGutenbergIDs() ([]int64, error) {
	path := env("LARK_GUTENBERG_IDS", "")
	if path == "" {
		if repo, err := repoRoot(); err == nil {
			path = filepath.Join(repo, "scripts", "gutenberg-ids.txt")
		} else {
			path = filepath.Join("scripts", "gutenberg-ids.txt")
		}
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		log.Printf("library: pinned Gutenberg ids not found at %s; falling back to catalog keywords", path)
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var ids []int64
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(strings.SplitN(line, "#", 2)[0])
		if id, err := strconv.ParseInt(line, 10, 64); err == nil && id > 0 {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

var gutenbergKeywords = []string{"children", "juvenile", "fairy", "fable", "myth", "poetry", "poem",
	"nursery", "tale", "legend", "folklore", "classic", "adventure", "literature", "fiction", "story"}

func selectGutenbergIDs(catalog map[int64]gutenbergMeta, limit int) []int64 {
	type scored struct {
		id    int64
		score int
	}
	list := make([]scored, 0, len(catalog))
	for id, meta := range catalog {
		text := strings.ToLower(meta.title + " " + meta.author)
		score := 0
		for _, word := range gutenbergKeywords {
			if strings.Contains(text, word) {
				score++
			}
		}
		list = append(list, scored{id, score})
	}
	slices.SortFunc(list, func(a, b scored) int {
		if a.score != b.score {
			return b.score - a.score
		}
		return int(a.id - b.id)
	})
	out := make([]int64, 0, min(limit, len(list)))
	for _, item := range list {
		if item.score == 0 || len(out) >= limit {
			break
		}
		out = append(out, item.id)
	}
	return out
}
