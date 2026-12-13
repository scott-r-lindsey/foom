package main

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestExtendedACL(t *testing.T) {
	dir := t.TempDir()
	if !safeACL(dir) || safeACL(filepath.Join(dir, "missing")) || safeACL(".") {
		t.Fatal("expected only an existing absolute path without an ACL to pass")
	}
	if output, err := exec.Command("/bin/chmod", "+a", "everyone deny delete", dir).CombinedOutput(); err != nil {
		t.Fatalf("set deny ACL: %v %s", err, output)
	}
	t.Cleanup(func() {
		if err := exec.Command("/bin/chmod", "-N", dir).Run(); err != nil {
			t.Error(err)
		}
	})
	if !safeACL(dir) {
		t.Fatal("deny-only ACL refused")
	}
	if output, err := exec.Command("/bin/chmod", "+a", "everyone allow list", dir).CombinedOutput(); err != nil {
		t.Fatalf("set fixture ACL: %v %s", err, output)
	}
	if safeACL(dir) {
		t.Fatal("mixed ACL accepted")
	}
}
