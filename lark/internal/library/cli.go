package library

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
)

func RunCLI(ctx context.Context, args []string, out, errOut io.Writer) error {
	flags := flag.NewFlagSet("library", flag.ContinueOnError)
	flags.SetOutput(errOut)
	download := flags.Bool("download", false, "download raw dumps and books")
	build := flags.Bool("build", false, "build SQLite indexes from raw files")
	force := flags.Bool("force", false, "rebuild indexes even when present")
	source := flags.String("source", "all", "all, enwiki, simple, or gutenberg")
	limit := flags.Int("limit", 3000, "maximum Gutenberg titles")
	jobs := flags.Int("jobs", 8, "parallel Gutenberg downloads")
	if err := flags.Parse(args); err != nil {
		return err
	}
	dir := env("LARK_LIBRARY_DIR", DefaultDir())
	if dir == "" {
		return errors.New("cannot resolve the library directory")
	}
	for _, sub := range []string{"raw", "books"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o700); err != nil {
			return err
		}
	}
	if !*download && !*build {
		return errors.New("expected --download or --build")
	}
	targets := []string{*source}
	if *source == "all" {
		targets = []string{"enwiki", "simple", "gutenberg"}
	}
	if *download {
		for _, src := range targets {
			var err error
			if src == "gutenberg" {
				err = downloadGutenberg(ctx, dir, *limit, *jobs, out)
			} else if src == "enwiki" || src == "simple" {
				err = downloadWikipedia(ctx, dir, src, out)
			}
			if err != nil {
				return err
			}
		}
	}
	if *build {
		for _, src := range targets {
			var err error
			if src == "gutenberg" {
				err = buildGutenberg(ctx, dir, *force, out)
			} else if src == "enwiki" || src == "simple" {
				err = buildWikipedia(ctx, dir, src, *force, out)
			}
			if err != nil {
				return err
			}
		}
	}
	return nil
}

func libraryLog(out io.Writer, format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	fmt.Fprintln(out, line)
	log.Print("library: " + line)
}
