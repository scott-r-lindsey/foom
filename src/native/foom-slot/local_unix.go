//go:build linux || darwin

package main

import (
	"os"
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

func init() {
	if len(os.Args) == 2 && os.Args[1] == "--lock-local" {
		if !localLock(os.NewFile(3, "identity")) {
			os.Exit(1)
		}
		os.Exit(0)
	}
}
