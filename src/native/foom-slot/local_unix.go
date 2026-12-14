//go:build linux || darwin

package main

import (
	"os"
	"path/filepath"
	"strconv"
	"syscall"
)

// flock belongs to the open file description shared with main and inherited
// by the SEA. Exiting this helper must never explicitly unlock it.
func localLock(file *os.File) bool {
	info, err := file.Stat()
	if err != nil || info.Mode() != 0600 {
		return false
	}
	raw := info.Sys().(*syscall.Stat_t)
	if raw.Uid != uint32(os.Geteuid()) || raw.Nlink != 1 {
		return false
	}
	locked, err := tryLock(file)
	return err == nil && locked
}

// Enumerate in the single-purpose child, never in multithreaded Electron.
// Include sparse descriptors above the current soft limit. Leave Go runtime
// descriptors usable until exec, and keep the enumeration fd open throughout.
func execLocal(path string) error {
	if !filepath.IsAbs(path) || filepath.Base(path) != "foom-host" {
		return syscall.EINVAL
	}
	directory, err := os.Open(descriptorDirectory)
	if err != nil {
		return err
	}
	defer directory.Close()
	names, err := directory.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, name := range names {
		fd, err := strconv.Atoi(name)
		if err != nil {
			return err
		}
		if fd >= 5 {
			if errno := closeOnExec(uintptr(fd)); errno != 0 {
				return errno
			}
		}
	}
	mode := "--local-fixture"
	if os.Args[1] == "--exec-desktop" {
		mode = "--local"
	}
	return syscall.Exec(path, []string{path, mode}, []string{})
}

func init() {
	if len(os.Args) == 3 && (os.Args[1] == "--exec-local" || os.Args[1] == "--exec-desktop") {
		_ = execLocal(os.Args[2])
		os.Exit(1)
	}
	if len(os.Args) == 2 && os.Args[1] == "--lock-local" {
		if !localLock(os.NewFile(3, "identity")) {
			os.Exit(1)
		}
		os.Exit(0)
	}
}
