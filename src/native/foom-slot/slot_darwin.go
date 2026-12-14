package main

import (
	"runtime"
	"syscall"
	"unsafe"
)

const lockRoot = "/private/tmp"

func machineCores() int {
	if cores, err := syscall.SysctlUint32("hw.logicalcpu"); err == nil && cores > 0 {
		return int(cores)
	}
	return fallbackCores()
}

// The Darwin syscall package exposes the libc call ABI used by Go's Unix
// bindings. Its three- and six-argument forms place the variadic argument
// in the right stack slot on Apple Silicon for ioctl and openat respectively.
//
//go:linkname libcCall3 syscall.syscall
func libcCall3(fn, a1, a2, a3 uintptr) (uintptr, uintptr, syscall.Errno)

//go:linkname libcCall6 syscall.syscall6
func libcCall6(fn, a1, a2, a3, a4, a5, a6 uintptr) (uintptr, uintptr, syscall.Errno)

//go:cgo_import_dynamic libc_openat openat "/usr/lib/libSystem.B.dylib"
//go:cgo_import_dynamic libc_mkdirat mkdirat "/usr/lib/libSystem.B.dylib"
//go:cgo_import_dynamic libc_ioctl ioctl "/usr/lib/libSystem.B.dylib"
var openAtAddress, mkdirAtAddress, ioctlAddress uintptr

func openAt(dir int, name string, flags int, mode uint32) (int, error) {
	path, err := syscall.BytePtrFromString(name)
	if err != nil {
		return -1, err
	}
	result, _, errno := libcCall6(openAtAddress, uintptr(dir), uintptr(unsafe.Pointer(path)), uintptr(flags), uintptr(mode), 0, 0)
	runtime.KeepAlive(path)
	if errno != 0 {
		return -1, errno
	}
	return int(result), nil
}

func mkdirAt(dir int, name string, mode uint32) error {
	path, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, errno := libcCall3(mkdirAtAddress, uintptr(dir), uintptr(unsafe.Pointer(path)), uintptr(mode))
	runtime.KeepAlive(path)
	if errno != 0 {
		return errno
	}
	return nil
}

func ttyGroup(fd int, request uint, group *int32) error {
	_, _, err := libcCall3(ioctlAddress, uintptr(fd), uintptr(request), uintptr(unsafe.Pointer(group)))
	runtime.KeepAlive(group)
	if err != 0 {
		return err
	}
	return nil
}

// Orphaned children on macOS are reaped by launchd.
func prepareGroupWait() error       { return nil }
func childWaitSelector(pid int) int { return pid }

const descriptorDirectory = "/dev/fd"

//go:cgo_import_dynamic libc_fcntl fcntl "/usr/lib/libSystem.B.dylib"
var fcntlAddress uintptr

func closeOnExec(fd uintptr) syscall.Errno {
	_, _, errno := libcCall3(fcntlAddress, fd, syscall.F_SETFD, syscall.FD_CLOEXEC)
	return errno
}
