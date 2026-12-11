//go:build linux || darwin

package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
)

func TestSignalCancelsWait(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		t.Run(sig.String(), func(t *testing.T) {
			dir := oneSlot(t)
			holder := fixtureCommand(t, dir, "holder")
			input, err := holder.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			defer input.Close()
			startFixture(t, holder, "holder ready", false)
			waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
			startFixture(t, waiter, "waiting for one of 1 validation slots", true)
			if err := waiter.Process.Signal(sig); err != nil {
				t.Fatal(err)
			}
			var exit *exec.ExitError
			if err := waiter.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 128+int(sig) {
				t.Fatalf("waiter exit=%v", err)
			}
			if err := input.Close(); err != nil {
				t.Fatal(err)
			}
			if err := holder.Wait(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRejectsUnixPermissionsAndSymlinks(t *testing.T) {
	dir := privateFixture(t)
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := privateDirectory(dir); err == nil {
		t.Fatal("accepted accessible directory")
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	if err := privateDirectory(link); err == nil {
		t.Fatal("accepted symlink directory")
	}
	file := filepath.Join(dir, "limit")
	if err := os.Symlink(link, file); err != nil {
		t.Fatal(err)
	}
	if _, err := slotLimit(dir); err == nil {
		t.Fatal("accepted symlink setting")
	}
}

func TestLockSurvivesCommandExitWhileDescendantHoldsIt(t *testing.T) {
	dir := oneSlot(t)
	path := filepath.Join(dir, "gate")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	gate, err := os.OpenFile(path, os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer gate.Close()
	defer func() { _, _ = gate.WriteString("\n") }()
	// A background shell retains the inherited descriptor after its leader exits.
	holder := fixtureCommand(t, dir, "--", "/bin/sh", "-c",
		`(IFS= read -r line < "$1") </dev/null >/dev/null 2>&1 &`, "fixture", path)
	if err := holder.Run(); err != nil {
		t.Fatal(err)
	}

	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true)
	if _, err := gate.WriteString("\n"); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err := waiter.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 37 {
		t.Fatalf("waiter exit=%v", err)
	}
}
