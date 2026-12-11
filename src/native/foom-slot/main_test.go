package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func privateFixture(t *testing.T) *os.File {
	t.Helper()
	temporary, err := os.MkdirTemp("", "foom-slot-fixture-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(temporary) })
	base, err := filepath.EvalSymlinks(temporary)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := privateDirectory(filepath.Join(base, "private"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dir.Close() })
	return dir
}

func TestLimit(t *testing.T) {
	dir := privateFixture(t)
	if actual, err := slotLimit(dir); err != nil || actual != max(1, machineCores()/2) {
		t.Fatalf("unexpected default %d, %v", actual, err)
	}
	for _, value := range []string{"", "0", "-1", "01", "+1", "1\r", "1\n2", " 1", "1025", strings.Repeat("9", 100)} {
		if err := os.WriteFile(filepath.Join(dir.Name(), "limit"), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := slotLimit(dir); err == nil {
			t.Errorf("accepted invalid limit %q", value)
		}
	}
	for _, value := range []string{"2", "2\n", "2\r\n"} {
		if err := os.WriteFile(filepath.Join(dir.Name(), "limit"), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		if actual, err := slotLimit(dir); err != nil || actual != 2 {
			t.Fatalf("unexpected override %d, %v", actual, err)
		}
	}
}

func TestInvalidSettingPreventsCommand(t *testing.T) {
	dir := privateFixture(t)
	if err := os.WriteFile(filepath.Join(dir.Name(), "limit"), []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	command := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv", "must not run")
	output, err := command.CombinedOutput()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 ||
		!strings.Contains(string(output), "invalid slot setting") ||
		strings.Contains(string(output), "must not run") {
		t.Fatalf("exit=%v, output=%q", err, output)
	}
}

func TestRejectsUnvalidatedState(t *testing.T) {
	path := filepath.Join(filepath.Dir(privateFixture(t).Name()), "occupied")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if handle, err := privateDirectory(path); err == nil {
		handle.Close()
		t.Fatal("accepted a file as a private directory")
	}
	dir := privateFixture(t)
	if err := os.Mkdir(filepath.Join(dir.Name(), "slot-0"), 0700); err != nil {
		t.Fatal(err)
	}
	if lock, err := acquire(context.Background(), dir, 1, func() {}); err == nil {
		lock.Close()
		t.Fatal("accepted a directory as a slot")
	}
}

func TestSlotsExhaustAndCancel(t *testing.T) {
	dir := privateFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for range 2 {
		lock, err := acquire(ctx, dir, 2, func() { t.Error("unexpected wait") })
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Close()
	}
	waits := 0
	_, err := acquire(ctx, dir, 2, func() {
		waits++
		cancel()
	})
	if !errors.Is(err, context.Canceled) || waits != 1 {
		t.Fatalf("waits=%d, error=%v", waits, err)
	}
}

// The test binary re-enters here with private temporary paths and fixture argv.
func TestSlotFixtureProcess(t *testing.T) {
	path := os.Getenv("FOOM_SLOT_TEST_DIR")
	if path == "" {
		return
	}
	dir, err := privateDirectory(path)
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	args := os.Args[3:]
	switch args[0] {
	case "holder":
		lock, err := acquire(context.Background(), dir, 1, func() {})
		if err != nil {
			t.Fatal(err)
		}
		fmt.Println("holder ready")
		_, _ = bufio.NewReader(os.Stdin).ReadByte()
		lock.Close()
	case "tree":
		leaf := append([]string{"-test.run=^TestSlotFixtureProcess$", "--"}, args[1:]...)
		if len(args) == 1 {
			leaf = append(leaf, "leaf")
		}
		command := exec.Command(os.Args[0], leaf...)
		command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
		if err := command.Run(); err != nil {
			t.Fatal(err)
		}
	case "leaf":
		fmt.Printf("leaf ready %d %d\n", os.Getpid(), os.Getppid())
		_, _ = bufio.NewReader(os.Stdin).ReadByte()
	case "signal-leaf":
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, stopSignals...)
		defer signal.Stop(signals)
		fmt.Println("leaf ready")
		<-signals
		if err := os.WriteFile(filepath.Join(dir.Name(), "signalled"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		_, _ = bufio.NewReader(os.Stdin).ReadByte()
	case "argv":
		fmt.Println(strings.Join(args[1:], "|"))
		os.Exit(37)
	default:
		code, err := run(args, func() (*os.File, *os.File, error) { return dir, dir, nil })
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(code)
	}
}

func fixtureCommand(t *testing.T, dir *os.File, args ...string) *exec.Cmd {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, os.Args[0], append([]string{"-test.run=^TestSlotFixtureProcess$", "--"}, args...)...)
	cmd.Env = append(os.Environ(), "FOOM_SLOT_TEST_DIR="+dir.Name())
	cmd.WaitDelay = time.Second
	return cmd
}

func startFixture(t *testing.T, command *exec.Cmd, ready string, stderr bool, input io.Closer) string {
	t.Helper()
	var output io.ReadCloser
	var err error
	if stderr {
		output, err = command.StderrPipe()
	} else {
		output, err = command.StdoutPipe()
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = output.Close() })
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if input != nil {
			// Give the wrapper a chance to reap its command group first.
			_ = input.Close()
		}
		if command.ProcessState == nil {
			if input == nil {
				_ = command.Process.Kill()
			}
			_ = command.Wait()
		}
	})
	if err := output.(*os.File).SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil && !errors.Is(err, os.ErrNoDeadline) {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(output).ReadString('\n')
	if err != nil || !strings.Contains(line, ready) {
		t.Fatalf("expected %q, got %q (%v)", ready, line, err)
	}
	return line
}

func oneSlot(t *testing.T) *os.File {
	t.Helper()
	dir := privateFixture(t)
	if err := os.WriteFile(filepath.Join(dir.Name(), "limit"), []byte("1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestCrashReleasesSlotAndWaitingCommandPreservesArgv(t *testing.T) {
	dir := oneSlot(t)
	holder := fixtureCommand(t, dir, "holder")
	input, err := holder.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	startFixture(t, holder, "holder ready", false, input)
	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv", "two words", "$literal; &")
	var stdout strings.Builder
	waiter.Stdout = &stdout
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := holder.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := holder.Wait(); err == nil {
		t.Fatal("holder should have crashed")
	}
	err = waiter.Wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 37 || stdout.String() != "two words|$literal; &\n" {
		t.Fatalf("exit=%v, stdout=%q", err, stdout.String())
	}
}

func TestHoldsSlotWhileGrandchildRuns(t *testing.T) {
	dir := oneSlot(t)
	holder := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "tree")
	input, err := holder.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	startFixture(t, holder, "leaf ready", false, input)
	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	if err := holder.Wait(); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err := waiter.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 37 {
		t.Fatalf("waiter exit=%v", err)
	}
}

func assertExit(t *testing.T, command *exec.Cmd, code int) {
	t.Helper()
	var exit *exec.ExitError
	if err := command.Wait(); !errors.As(err, &exit) || exit.ExitCode() != code {
		t.Fatalf("wanted exit %d, got %v", code, err)
	}
}
