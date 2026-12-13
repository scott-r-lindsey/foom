package main

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestExtendedACL(t *testing.T) {
	dir := t.TempDir()
	if !noExtendedACL(dir) || noExtendedACL(filepath.Join(dir, "missing")) || noExtendedACL(".") {
		t.Fatal("expected only an existing absolute path without an ACL to pass")
	}
	if output, err := exec.Command("/bin/chmod", "+a", "everyone allow list", dir).CombinedOutput(); err != nil {
		t.Fatalf("set fixture ACL: %v %s", err, output)
	}
	if noExtendedACL(dir) {
		t.Fatal("extended ACL accepted")
	}
}
