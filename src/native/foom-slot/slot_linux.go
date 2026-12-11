package main

import (
	"os"
	"strings"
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
