package main

import (
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"
)

//go:cgo_import_dynamic libc_getattrlist getattrlist "/usr/lib/libSystem.B.dylib"
var getattrlistAddress uintptr

func safeACL(name string) bool {
	path, err := syscall.BytePtrFromString(name)
	if err != nil || !filepath.IsAbs(name) {
		return false
	}
	const (
		attrBitMapCount         = 5
		attrCmnExtendedSecurity = 0x00400000
		fsoptNoFollow           = 1
		fsoptReportFullSize     = 4
	)
	attrs := [6]uint32{attrBitMapCount, attrCmnExtendedSecurity}
	return checkDarwinACL(func(result []byte) bool {
		status, _, errno := libcCall6(getattrlistAddress, uintptr(unsafe.Pointer(path)),
			uintptr(unsafe.Pointer(&attrs)), uintptr(unsafe.Pointer(&result[0])),
			uintptr(len(result)), fsoptNoFollow|fsoptReportFullSize, 0)
		runtime.KeepAlive(path)
		runtime.KeepAlive(result)
		return status == 0 && errno == 0
	})
}

func init() {
	if len(os.Args) >= 3 && os.Args[1] == "--check-acl" {
		for _, name := range os.Args[2:] {
			if !safeACL(name) {
				os.Exit(1)
			}
		}
		os.Exit(0)
	}
}
