// foom-slot is a standalone OS helper. The lock is advisory and independent of Foom sessions.
package main

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

//go:embed GO-LICENSE.txt
var goLicense string

const retryInterval = 100 * time.Millisecond

func slotLimit(dir string) (int, error) {
	file, err := openPrivateFile(filepath.Join(dir, "limit"), false)
	if errors.Is(err, os.ErrNotExist) {
		// NumCPU can reflect process affinity. Use the same machine-wide count
		// for children even when they have different process affinity.
		return max(1, machineCores()/2), nil
	}
	if err != nil {
		return 0, err
	}
	defer file.Close()
	bytes, err := io.ReadAll(io.LimitReader(file, 17))
	if err != nil {
		return 0, err
	}
	value := string(bytes)
	if strings.HasSuffix(value, "\n") {
		value = strings.TrimSuffix(strings.TrimSuffix(value, "\n"), "\r")
	}
	limit, err := strconv.Atoi(value)
	if err != nil || limit < 1 || limit > 1024 || strconv.Itoa(limit) != value {
		return 0, errors.New("limit must be a decimal integer from 1 to 1024")
	}
	return limit, nil
}

func acquire(ctx context.Context, dir string, limit int, waiting func()) (*os.File, error) {
	ticker := time.NewTicker(retryInterval)
	defer ticker.Stop()
	announced := false
	for {
		for index := 0; index < limit; index++ {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			file, err := openPrivateFile(filepath.Join(dir, fmt.Sprintf("slot-%d", index)), true)
			if err != nil {
				return nil, err
			}
			locked, err := tryLock(file)
			if locked && err == nil {
				return file, nil
			}
			file.Close()
			if err != nil {
				return nil, err
			}
		}
		if !announced {
			waiting()
			announced = true
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

func run(args []string, state func() (string, string, error)) (int, error) {
	if len(args) < 2 || args[0] != "--" || args[1] == "" {
		return 2, errors.New("usage: foom-slot -- <command> [args…]")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, stopSignals...)
	defer signal.Stop(signals)
	stopping := make(chan os.Signal, 1)
	go func() {
		select {
		case sig := <-signals:
			stopping <- sig
			cancel()
		case <-ctx.Done():
		}
	}()
	settingsDir, lockDir, err := state()
	if err != nil {
		return 1, err
	}
	limit, err := slotLimit(settingsDir)
	if err != nil {
		return 1, fmt.Errorf("invalid slot setting in %q: %w", settingsDir, err)
	}
	lock, err := acquire(ctx, lockDir, limit, func() {
		fmt.Fprintf(os.Stderr, "foom-slot: waiting for one of %d validation slots to run %q\n", limit, args[1])
	})
	if errors.Is(err, context.Canceled) {
		return signalCode(<-stopping), nil
	}
	if err != nil {
		return 1, err
	}
	defer lock.Close()
	if ctx.Err() != nil {
		return signalCode(<-stopping), nil
	}
	return runCommand(args[1:], lock, stopping)
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--license" {
		fmt.Print(goLicense)
		return
	}
	code, err := run(os.Args[1:], slotDirectories)
	if err != nil {
		fmt.Fprintln(os.Stderr, "foom-slot:", err)
	}
	os.Exit(code)
}

func fallbackCores() int { return runtime.NumCPU() }
