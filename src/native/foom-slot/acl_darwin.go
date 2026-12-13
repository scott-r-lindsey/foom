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

// Darwin returns a length word and an attrreference_t with zero data length
// when there is no ACL. FSOPT_REPORT_FULLSIZE makes even a truncated ACL
// distinguishable from that fixed-size result. Never follow the final link.
func noExtendedACL(name string) bool {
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
	var result [3]uint32
	status, _, errno := libcCall6(getattrlistAddress, uintptr(unsafe.Pointer(path)),
		uintptr(unsafe.Pointer(&attrs)), uintptr(unsafe.Pointer(&result)),
		unsafe.Sizeof(result), fsoptNoFollow|fsoptReportFullSize, 0)
	runtime.KeepAlive(path)
	return status == 0 && errno == 0 && result[0] == uint32(unsafe.Sizeof(result)) && result[2] == 0
}

func init() {
	if len(os.Args) >= 3 && os.Args[1] == "--check-no-acl" {
		for _, name := range os.Args[2:] {
			if !noExtendedACL(name) {
				os.Exit(1)
			}
		}
		os.Exit(0)
	}
}
