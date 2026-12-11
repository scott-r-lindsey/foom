//go:build linux || darwin

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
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
			startFixture(t, holder, "holder ready", false, input)
			waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
			startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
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

func privateDirectory(path string) (*os.File, error) {
	base, err := openBase(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer base.Close()
	return privateDirectoryAt(base, filepath.Base(path))
}

func TestRejectsUnixPermissionsAndSymlinks(t *testing.T) {
	dir := privateFixture(t)
	if err := os.Chmod(dir.Name(), 0755); err != nil {
		t.Fatal(err)
	}
	if handle, err := privateDirectory(dir.Name()); err == nil {
		handle.Close()
		t.Fatal("accepted accessible directory")
	}

	root := filepath.Dir(dir.Name())
	link := filepath.Join(root, "link")
	if err := os.Symlink(dir.Name(), link); err != nil {
		t.Fatal(err)
	}
	if handle, err := privateDirectory(link); err == nil {
		handle.Close()
		t.Fatal("accepted symlink directory")
	}
	if handle, err := openBase(link); err == nil {
		handle.Close()
		t.Fatal("accepted symlink ancestor")
	}
	unsafe := filepath.Join(root, "writable")
	if err := os.Mkdir(unsafe, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(unsafe, 0777); err != nil {
		t.Fatal(err)
	}
	if handle, err := openBase(unsafe); err == nil {
		handle.Close()
		t.Fatal("accepted replaceable ancestor")
	}
	file := filepath.Join(dir.Name(), "limit")
	if err := os.Symlink(link, file); err != nil {
		t.Fatal(err)
	}
	if _, err := slotLimit(dir); err == nil {
		t.Fatal("accepted symlink setting")
	}
}

func TestStateOpensStayInValidatedDirectory(t *testing.T) {
	dir := oneSlot(t)
	moved := dir.Name() + "-moved"
	if err := os.Rename(dir.Name(), moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir.Name(), 0700); err != nil {
		t.Fatal(err)
	}
	if limit, err := slotLimit(dir); err != nil || limit != 1 {
		t.Fatalf("validated limit = %d, %v", limit, err)
	}
	slot, err := openPrivateFile(dir, "slot-0", true)
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Close()
	if _, err := os.Stat(filepath.Join(moved, "slot-0")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir.Name(), "slot-0")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("created slot in replacement directory: %v", err)
	}
}

func awaitFixture(t *testing.T, ready func() bool) {
	t.Helper()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	tick := time.NewTicker(20 * time.Millisecond)
	defer tick.Stop()
	for !ready() {
		select {
		case <-timeout.C:
			t.Fatal("fixture did not reach its readiness condition")
		case <-tick.C:
		}
	}
}

func TestLockSurvivesLeaderExitAndDescriptorScrubbing(t *testing.T) {
	dir := oneSlot(t)
	holder, input, _ := startOrphanFixture(t, dir, true)

	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	assertExit(t, holder, 23)
	assertExit(t, waiter, 37)
}

func startOrphanFixture(t *testing.T, dir *os.File, scrub bool) (*exec.Cmd, io.Closer, int) {
	t.Helper()
	// Become the fallback reaper on Linux if the test kills the wrapper.
	if err := prepareGroupWait(); err != nil {
		t.Fatal(err)
	}
	// EOF releases the worker even if it has not begun reading yet.
	script := `exec 4<&0; (IFS= read -r line; :) <&4 4<&- >/dev/null 2>&1`
	if scrub {
		script += " 3>&-"
	}
	script += ` & printf 'leader %s\n' "$$"; exit 23`
	holder := fixtureCommand(t, dir, "--", "/bin/sh", "-c", script)
	readGate, input, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	// Keep the writer independent of holder.Wait so the crash case can
	// observe the lock while the worker remains blocked on stdin.
	holder.Stdin = readGate
	t.Cleanup(func() { _ = readGate.Close() })
	t.Cleanup(func() { _ = input.Close() })
	var leader int
	t.Cleanup(func() {
		if leader > 0 && !fixtureGroupDrained(leader) {
			if err := syscall.Kill(-leader, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
				t.Error(err)
			}
			awaitFixture(t, func() bool { return fixtureGroupDrained(leader) })
		}
	})
	line := startFixture(t, holder, "leader ", false, input)
	if err := readGate.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Sscanf(line, "leader %d", &leader); err != nil {
		t.Fatal(err)
	}
	awaitFixture(t, func() bool { return errors.Is(syscall.Kill(leader, 0), syscall.ESRCH) })
	return holder, input, leader
}

func fixtureGroupDrained(group int) bool {
	for {
		pid, err := syscall.Wait4(-group, nil, syscall.WNOHANG, nil)
		if pid <= 0 && !errors.Is(err, syscall.EINTR) {
			return errors.Is(syscall.Kill(-group, 0), syscall.ESRCH)
		}
	}
}

func TestWrapperCrashLeavesLockWithLiveDescendant(t *testing.T) {
	dir := oneSlot(t)
	holder, input, group := startOrphanFixture(t, dir, false)
	if err := holder.Process.Signal(syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err := holder.Wait(); !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("wanted wrapper SIGKILL, got %v", err)
	}

	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	awaitFixture(t, func() bool { return fixtureGroupDrained(group) })
	assertExit(t, waiter, 37)
}

func TestWrapperSignalStopsGroupBeforeReleasingSlot(t *testing.T) {
	dir := oneSlot(t)
	holder := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "tree", "signal-leaf")
	input, err := holder.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	startFixture(t, holder, "leaf ready", false, input)
	if err := holder.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	awaitFixture(t, func() bool {
		_, err := os.Stat(filepath.Join(dir.Name(), "signalled"))
		return err == nil
	})

	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := input.Close(); err != nil {
		t.Fatal(err)
	}
	assertExit(t, holder, 143)
	assertExit(t, waiter, 37)
}
