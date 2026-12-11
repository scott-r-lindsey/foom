//go:build linux || darwin

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}

func signalCode(sig os.Signal) int { return 128 + int(sig.(syscall.Signal)) }

const directoryFlags = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_NOFOLLOW | syscall.O_CLOEXEC

// Open each ancestor without following links. A trusted owner must control
// replacement of the next component, including in shared sticky roots.
func openBase(path string) (*os.File, error) {
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("slot directory base must be absolute: %q", path)
	}
	fd, err := syscall.Open("/", directoryFlags, 0)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(fd), "/")
	for _, part := range strings.Split(strings.TrimPrefix(filepath.Clean(path), "/"), "/") {
		if part != "" {
			child, err := openDirectoryAt(dir, part)
			dir.Close()
			if err != nil {
				return nil, err
			}
			dir = child
		}
		info, err := dir.Stat()
		if err != nil {
			dir.Close()
			return nil, err
		}
		owner := info.Sys().(*syscall.Stat_t).Uid
		if (owner != 0 && owner != uint32(os.Geteuid())) ||
			(info.Mode()&0022 != 0 && info.Mode()&os.ModeSticky == 0) {
			dir.Close()
			return nil, fmt.Errorf("unsafe slot directory base %q", dir.Name())
		}
	}
	return dir, nil
}

func openDirectoryAt(parent *os.File, name string) (*os.File, error) {
	path := filepath.Join(parent.Name(), name)
	fd, err := openAt(int(parent.Fd()), name, directoryFlags, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open directory", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

func privateDirectoryAt(parent *os.File, name string) (*os.File, error) {
	if err := mkdirAt(int(parent.Fd()), name, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, &os.PathError{Op: "mkdir", Path: filepath.Join(parent.Name(), name), Err: err}
	}
	dir, err := openDirectoryAt(parent, name)
	if err != nil {
		return nil, err
	}
	info, err := dir.Stat()
	if err != nil {
		dir.Close()
		return nil, err
	}
	if info.Mode() != os.ModeDir|0700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		dir.Close()
		return nil, fmt.Errorf("unsafe private directory %q (requires owner-only mode 0700)", dir.Name())
	}
	return dir, nil
}

func slotDirectories() (*os.File, *os.File, error) {
	account, err := user.LookupId(strconv.Itoa(os.Geteuid()))
	if err != nil {
		return nil, nil, errors.New("cannot locate the account home directory")
	}
	host, err := machineSettingName()
	if err != nil {
		return nil, nil, err
	}
	home, err := openBase(account.HomeDir)
	if err != nil {
		return nil, nil, err
	}
	defer home.Close()
	parent, err := privateDirectoryAt(home, ".foom-slots")
	if err != nil {
		return nil, nil, err
	}
	defer parent.Close()
	tmp, err := openBase(lockRoot)
	if err != nil {
		return nil, nil, err
	}
	defer tmp.Close()
	settings, err := privateDirectoryAt(parent, host)
	if err != nil {
		return nil, nil, err
	}
	// Use a fixed host-local temporary directory shared by all profiles, regardless of TMPDIR.
	locks, err := privateDirectoryAt(tmp, fmt.Sprintf("foom-slots-%d", os.Geteuid()))
	if err != nil {
		settings.Close()
		return nil, nil, err
	}
	return settings, locks, nil
}

func openPrivateFile(dir *os.File, name string, create bool) (*os.File, error) {
	flags := syscall.O_RDONLY
	if create {
		flags = syscall.O_RDWR | syscall.O_CREAT
	}
	// NONBLOCK lets us reject special files without blocking in open.
	path := filepath.Join(dir.Name(), name)
	fd, err := openAt(int(dir.Fd()), name, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0600)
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

func foregroundTerminal() *os.File {
	fd, err := syscall.Open("/dev/tty", syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	tty := os.NewFile(uintptr(fd), "/dev/tty")
	var group int32
	if err := ttyGroup(fd, syscall.TIOCGPGRP, &group); err != nil || int(group) != syscall.Getpgrp() {
		tty.Close()
		return nil
	}
	return tty
}

func terminalGroup(tty *os.File) int {
	var group int32
	if tty != nil {
		_ = ttyGroup(int(tty.Fd()), syscall.TIOCGPGRP, &group)
	}
	return int(group)
}

func setForeground(tty *os.File, group int) {
	// The wrapper is in the background while the command owns the tty.
	ignored := signal.Ignored(syscall.SIGTTOU)
	signal.Ignore(syscall.SIGTTOU)
	if !ignored {
		defer signal.Reset(syscall.SIGTTOU)
	}
	value := int32(group)
	_ = ttyGroup(int(tty.Fd()), syscall.TIOCSPGRP, &value)
}

func suspendForegroundJob(tty *os.File, commandGroup int) {
	wrapperGroup := syscall.Getpgrp()
	if wrapperGroup != os.Getpid() || terminalGroup(tty) != commandGroup {
		return
	}
	// A shell-managed foreground job needs to stop the wrapper as well, so
	// the shell can reclaim the terminal and later resume it with fg or bg.
	setForeground(tty, wrapperGroup)
	_ = syscall.Kill(os.Getpid(), syscall.SIGSTOP)
	if terminalGroup(tty) == wrapperGroup {
		setForeground(tty, commandGroup)
	}
	_ = syscall.Kill(-commandGroup, syscall.SIGCONT)
}

func runCommand(args []string, lock *os.File, stopping <-chan os.Signal) (int, error) {
	path, err := exec.LookPath(args[0])
	if err != nil {
		return 1, err
	}
	if err := prepareGroupWait(); err != nil {
		return 1, err
	}
	attributes := &os.ProcAttr{
		// Inherited copies keep the flock alive if the wrapper is killed.
		// The group waiter still covers members that close their copy.
		Files: []*os.File{os.Stdin, os.Stdout, os.Stderr, lock},
		Sys:   &syscall.SysProcAttr{Setpgid: true},
	}
	tty := foregroundTerminal()
	group := 0
	if tty != nil {
		defer tty.Close()
		// The OS makes the new group foreground before exec, so interactive
		// commands can read immediately and receive terminal-generated signals.
		attributes.Sys.Foreground = true
		attributes.Sys.Ctty = int(tty.Fd())
		// A failed exec may already have moved the terminal to the failed group.
		defer func() {
			foreground := terminalGroup(tty)
			if foreground > 0 && (foreground == group || group == 0) {
				setForeground(tty, syscall.Getpgrp())
			}
		}()
	}
	children := make(chan os.Signal, 1)
	signal.Notify(children, syscall.SIGCHLD)
	defer signal.Stop(children)
	process, err := os.StartProcess(path, args, attributes)
	if err != nil {
		return 1, err
	}
	defer process.Release()
	group = process.Pid
	// Linux adopts orphaned children from all process groups. Reap them while
	// the leader runs, using one waiter so no reaper can steal its exit status.
	selector := childWaitSelector(group)
	var status syscall.WaitStatus
	leaderDone := false
	var groupChanges <-chan time.Time
	for {
		for {
			var change syscall.WaitStatus
			pid, waitErr := syscall.Wait4(selector, &change, syscall.WNOHANG|syscall.WUNTRACED, nil)
			if errors.Is(waitErr, syscall.EINTR) {
				continue
			}
			if pid <= 0 {
				if waitErr != nil && (!leaderDone || !errors.Is(waitErr, syscall.ECHILD)) {
					err = waitErr
					leaderDone = true
				}
				break
			}
			if pid != group {
				continue
			}
			if change.Stopped() {
				suspendForegroundJob(tty, group)
			} else {
				status = change
				leaderDone = true
			}
		}
		if leaderDone {
			// Descendants can outlive the leader and close every descriptor.
			// Keep the lock until the kernel reports an empty command group.
			if errors.Is(syscall.Kill(-group, 0), syscall.ESRCH) {
				break
			}
			if groupChanges == nil {
				// On macOS launchd reaps orphaned group members without
				// sending this wrapper SIGCHLD when they exit.
				ticker := time.NewTicker(retryInterval)
				defer ticker.Stop()
				groupChanges = ticker.C
			}
		}
		select {
		case sig := <-stopping:
			_ = syscall.Kill(-group, sig.(syscall.Signal))
		case <-children:
		case <-groupChanges:
		}
	}
	if err != nil {
		return 1, err
	}
	if status.Signaled() {
		return signalCode(status.Signal()), nil
	}
	return status.ExitStatus(), nil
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
