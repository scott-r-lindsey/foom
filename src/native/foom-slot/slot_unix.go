//go:build linux || darwin

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
)

var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}

func signalCode(sig os.Signal) int { return 128 + int(sig.(syscall.Signal)) }

func privateDirectory(path string) error {
	if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	stat, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !stat.IsDir() || stat.Mode() != os.ModeDir|0700 ||
		stat.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("unsafe private directory %q (requires owner-only mode 0700)", path)
	}
	return nil
}

func slotDirectories() (string, string, error) {
	account, err := user.LookupId(strconv.Itoa(os.Geteuid()))
	if err != nil || !filepath.IsAbs(account.HomeDir) {
		return "", "", errors.New("cannot locate the account home directory")
	}
	host, err := machineSettingName()
	if err != nil {
		return "", "", err
	}
	parent := filepath.Join(account.HomeDir, ".foom-slots")
	settings := filepath.Join(parent, host)
	// Use a fixed host-local temporary directory shared by all profiles, regardless of TMPDIR.
	locks := fmt.Sprintf("%s/foom-slots-%d", lockRoot, os.Geteuid())
	for _, path := range []string{parent, settings, locks} {
		if err := privateDirectory(path); err != nil {
			return "", "", err
		}
	}
	return settings, locks, nil
}

func openPrivateFile(path string, create bool) (*os.File, error) {
	flags := syscall.O_RDONLY
	if create {
		flags = syscall.O_RDWR | syscall.O_CREAT
	}
	// NONBLOCK lets us reject special files without blocking in open.
	fd, err := syscall.Open(path, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	stat, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	raw := stat.Sys().(*syscall.Stat_t)
	if !stat.Mode().IsRegular() || stat.Mode()&^0700 != 0 ||
		raw.Uid != uint32(os.Geteuid()) || raw.Nlink != 1 {
		file.Close()
		return nil, fmt.Errorf("unsafe private file %q (requires an owner-only regular file)", path)
	}
	return file, nil
}

func tryLock(file *os.File) (bool, error) {
	err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return false, nil
	}
	return err == nil, err
}

func runCommand(args []string, lock *os.File, stopping <-chan os.Signal) (int, error) {
	command := exec.Command(args[0], args[1:]...)
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Keep the lock in the wrapper for the command's lifetime. Inherit the
	// same open file description so normal descendants can keep it alive
	// even if the wrapper or its direct subprocess is killed.
	command.ExtraFiles = []*os.File{lock}
	if err := command.Start(); err != nil {
		return 1, err
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	var err error
	select {
	case err = <-done:
	case sig := <-stopping:
		_ = command.Process.Signal(sig)
		err = <-done
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		status := exit.Sys().(syscall.WaitStatus)
		if status.Signaled() {
			return signalCode(status.Signal()), nil
		}
		return exit.ExitCode(), nil
	}
	if err != nil {
		return 1, err
	}
	return 0, nil
}

func machineSettingName() (string, error) {
	host, err := os.Hostname()
	if err != nil {
		return "", err
	}
	for _, c := range host {
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-') {
			return "", errors.New("machine hostname cannot be used for slot settings")
		}
	}
	// The prefix also gives '.' and '..' no path semantics.
	return "host-" + host, nil
}
