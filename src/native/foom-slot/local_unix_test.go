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
