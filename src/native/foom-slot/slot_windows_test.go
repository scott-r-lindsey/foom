package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestWrapperCrashTerminatesWindowsJobAndReleasesSlot(t *testing.T) {
	dir := oneSlot(t)
	holder := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "tree")
	input, err := holder.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	line := startFixture(t, holder, "leaf ready", false, input)
	var leaf, leader uint32
	if _, err := fmt.Sscanf(line, "leaf ready %d %d", &leaf, &leader); err != nil {
		t.Fatal(err)
	}
	var members []syscall.Handle
	for _, pid := range []uint32{leaf, leader} {
		handle, err := syscall.OpenProcess(syscall.SYNCHRONIZE|syscall.PROCESS_TERMINATE, false, pid)
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			defer syscall.CloseHandle(handle)
			result, err := syscall.WaitForSingleObject(handle, 0)
			if err == nil && result != syscall.WAIT_OBJECT_0 {
				_ = syscall.TerminateProcess(handle, 1)
				result, err = syscall.WaitForSingleObject(handle, 5000)
			}
			if err != nil || result != syscall.WAIT_OBJECT_0 {
				t.Errorf("Job member survived fixture cleanup: %v (%v)", result, err)
			}
		}()
		members = append(members, handle)
	}
	waiter := fixtureCommand(t, dir, "--", os.Args[0], "-test.run=^TestSlotFixtureProcess$", "--", "argv")
	startFixture(t, waiter, "waiting for one of 1 validation slots", true, nil)
	if err := holder.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err := holder.Wait(); err == nil {
		t.Fatal("wrapper should have crashed")
	}
	for _, member := range members {
		result, err := syscall.WaitForSingleObject(member, 5000)
		if err != nil || result != syscall.WAIT_OBJECT_0 {
			t.Fatalf("Job member survived wrapper termination: %v (%v)", result, err)
		}
	}
	assertExit(t, waiter, 37)
}

func TestLiveWindowsStateCannotBeRenamed(t *testing.T) {
	dir := oneSlot(t)
	slot, err := openPrivateFile(dir, "slot-0", true)
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Close()
	for _, path := range []string{dir.Name(), filepath.Join(dir.Name(), "slot-0")} {
		if err := os.Rename(path, path+"-renamed"); err == nil {
			t.Fatalf("renamed held state object %q", path)
		}
	}
}
