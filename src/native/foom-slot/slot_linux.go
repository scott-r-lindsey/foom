package main

import (
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const lockRoot = "/tmp"

func machineCores() int {
	if cpuinfo, err := os.ReadFile("/proc/stat"); err == nil {
		cores := strings.Count(string(cpuinfo), "\ncpu")
		if cores > 0 {
			return cores
		}
	}
	return fallbackCores()
}

var openAt = syscall.Openat
var mkdirAt = syscall.Mkdirat

func ttyGroup(fd int, request uint, group *int32) error {
	_, _, err := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), uintptr(request), uintptr(unsafe.Pointer(group)))
	if err != 0 {
		return err
	}
	return nil
}

func prepareGroupWait() error {
	// Adopt orphaned group members so we can reap them even when the host's PID 1
	// does not reap promptly (for example, in containers).
	const prSetChildSubreaper = 36
	_, _, err := syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0, 0, 0, 0)
	if err != 0 {
		return err
	}
	return nil
}

func childWaitSelector(int) int { return -1 }

const descriptorDirectory = "/proc/self/fd"

func closeOnExec(fd uintptr) syscall.Errno {
	_, _, errno := syscall.Syscall(syscall.SYS_FCNTL, fd, syscall.F_SETFD, syscall.FD_CLOEXEC)
	return errno
}
