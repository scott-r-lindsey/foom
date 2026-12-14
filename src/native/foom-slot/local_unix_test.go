//go:build linux || darwin

package main

import (
	"os"
	"os/exec"
	"testing"
)

func TestLifetimeLock(t *testing.T) {
	first, err := os.CreateTemp(t.TempDir(), "identity")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	other, err := os.Open(first.Name())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	cmd := exec.Command(os.Args[0], "--lock-local")
	cmd.ExtraFiles = []*os.File{first}
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if localLock(other) {
		t.Fatal("lock did not survive helper")
	}
	first.Close()
	if !localLock(other) {
		t.Fatal("lock did not drain")
	}
	if err := other.Chmod(0644); err != nil || localLock(other) {
		t.Fatal("unsafe mode")
	}
}

// Run the test executable as the SEA and check the identity of inherited
// files, since startup itself may already have reused a descriptor number.
func init() {
	if len(os.Args) != 2 || (os.Args[1] != "--local-fixture" && os.Args[1] != "--local") {
		return
	}
	bootstrap, err := os.NewFile(3, "bootstrap").Stat()
	if err != nil {
		os.Exit(1)
	}
	lock, err := os.NewFile(4, "lock").Stat()
	if err != nil || !os.SameFile(bootstrap, lock) {
		os.Exit(1)
	}
	for _, fd := range []uintptr{5, 80} {
		if info, err := os.NewFile(fd, "extra").Stat(); err == nil && os.SameFile(info, lock) {
			os.Exit(1)
		}
	}
	os.Exit(0)
}

func TestLocalExec(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "identity")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	path := t.TempDir() + "/foom-host"
	if err := os.Symlink(os.Args[0], path); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"--exec-local", "--exec-desktop"} {
		cmd := exec.Command(os.Args[0], mode, path)
		cmd.ExtraFiles = make([]*os.File, 78)
		for _, i := range []int{0, 1, 2, 77} {
			cmd.ExtraFiles[i] = file
		}
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
	}
	if execLocal("foom-host") == nil {
		t.Fatal("relative executable")
	}
}
