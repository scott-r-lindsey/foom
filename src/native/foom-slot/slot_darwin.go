package main

import "syscall"

const lockRoot = "/private/tmp"

func machineCores() int {
	if cores, err := syscall.SysctlUint32("hw.logicalcpu"); err == nil && cores > 0 {
		return int(cores)
	}
	return fallbackCores()
}
