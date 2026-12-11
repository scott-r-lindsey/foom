package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var stopSignals = []os.Signal{os.Interrupt, syscall.SIGTERM}

func signalCode(sig os.Signal) int { return 128 + int(sig.(syscall.Signal)) }

var (
	kernel32                = syscall.NewLazyDLL("kernel32.dll")
	advapi32                = syscall.NewLazyDLL("advapi32.dll")
	shell32                 = syscall.NewLazyDLL("shell32.dll")
	ole32                   = syscall.NewLazyDLL("ole32.dll")
	lockFileEx              = kernel32.NewProc("LockFileEx")
	getActiveProcessorCount = kernel32.NewProc("GetActiveProcessorCount")
	createJob               = kernel32.NewProc("CreateJobObjectW")
	setJob                  = kernel32.NewProc("SetInformationJobObject")
	queryJob                = kernel32.NewProc("QueryInformationJobObject")
	initializeAttributes    = kernel32.NewProc("InitializeProcThreadAttributeList")
	updateAttribute         = kernel32.NewProc("UpdateProcThreadAttribute")
	deleteAttributes        = kernel32.NewProc("DeleteProcThreadAttributeList")
	terminateJob            = kernel32.NewProc("TerminateJobObject")
	resumeThread            = kernel32.NewProc("ResumeThread")
	getKnownFolder          = shell32.NewProc("SHGetKnownFolderPath")
	freeKnownFolder         = ole32.NewProc("CoTaskMemFree")
	convertSD               = advapi32.NewProc("ConvertStringSecurityDescriptorToSecurityDescriptorW")
	getDACL                 = advapi32.NewProc("GetSecurityDescriptorDacl")
	getControl              = advapi32.NewProc("GetSecurityDescriptorControl")
	getSecurity             = advapi32.NewProc("GetSecurityInfo")
	equalSID                = advapi32.NewProc("EqualSid")
)

const (
	openReparsePoint = 0x00200000
	backupSemantics  = 0x02000000
	readControl      = 0x00020000
	reparsePoint     = 0x400
	sharePrivate     = syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE
)

func machineCores() int {
	cores, _, _ := getActiveProcessorCount.Call(0xffff) // ALL_PROCESSOR_GROUPS
	if cores > 0 {
		return int(cores)
	}
	return fallbackCores()
}

func slotDirectories() (*os.File, *os.File, error) {
	// FOLDERID_LocalAppData, independent of launch environment and profile.
	folder := syscall.GUID{Data1: 0xf1b32785, Data2: 0x6fba, Data3: 0x4fcf,
		Data4: [8]byte{0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91}}
	var path *uint16
	result, _, _ := getKnownFolder.Call(uintptr(unsafe.Pointer(&folder)), 0, 0, uintptr(unsafe.Pointer(&path)))
	if result != 0 || path == nil {
		return nil, nil, fmt.Errorf("cannot locate Local AppData (HRESULT %#x)", result)
	}
	defer freeKnownFolder.Call(uintptr(unsafe.Pointer(path)))
	length := 0
	for *(*uint16)(unsafe.Add(unsafe.Pointer(path), 2*length)) != 0 {
		length++
	}
	dir := filepath.Join(syscall.UTF16ToString(unsafe.Slice(path, length)), "FoomSlots")
	handle, err := privateDirectory(dir)
	return handle, handle, err
}

type aclHeader struct {
	revision, reservedByte       byte
	size, aceCount, reservedWord uint16
}

func descriptorDACL(sd uintptr) (*aclHeader, error) {
	var present, defaulted uint32
	var acl *aclHeader
	ok, _, err := getDACL.Call(sd, uintptr(unsafe.Pointer(&present)), uintptr(unsafe.Pointer(&acl)), uintptr(unsafe.Pointer(&defaulted)))
	if ok == 0 {
		return nil, err
	}
	if present == 0 || acl == nil {
		return nil, errors.New("missing private directory ACL")
	}
	return acl, nil
}

func aclBytes(acl *aclHeader) []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(acl)), acl.size)
}

func privateDirectory(path string) (*os.File, error) {
	token, err := syscall.OpenCurrentProcessToken()
	if err != nil {
		return nil, err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return nil, err
	}
	sid, err := user.User.Sid.String()
	if err != nil {
		return nil, err
	}
	sddl, err := syscall.UTF16PtrFromString("O:" + sid + "D:P(A;OICI;FA;;;" + sid + ")")
	if err != nil {
		return nil, err
	}
	var expected uintptr
	ok, _, callErr := convertSD.Call(uintptr(unsafe.Pointer(sddl)), 1, uintptr(unsafe.Pointer(&expected)), 0)
	if ok == 0 {
		return nil, callErr
	}
	defer syscall.LocalFree(syscall.Handle(expected))
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	attrs := syscall.SecurityAttributes{Length: uint32(unsafe.Sizeof(syscall.SecurityAttributes{})), SecurityDescriptor: expected}
	if err := syscall.CreateDirectory(name, &attrs); err != nil && !errors.Is(err, syscall.ERROR_ALREADY_EXISTS) {
		return nil, err
	}
	handle, err := syscall.CreateFile(name, readControl, sharePrivate, nil, syscall.OPEN_EXISTING, openReparsePoint|backupSemantics, 0)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			_ = syscall.CloseHandle(handle)
		}
	}()
	var info syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(handle, &info); err != nil {
		return nil, err
	}
	unsafeDir := fmt.Errorf("unsafe private directory %q (requires a protected owner-only ACL)", path)
	if info.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|reparsePoint) != syscall.FILE_ATTRIBUTE_DIRECTORY {
		return nil, unsafeDir
	}
	var owner, actual uintptr
	var acl *aclHeader
	result, _, _ := getSecurity.Call(uintptr(handle), 1, 5, uintptr(unsafe.Pointer(&owner)), 0,
		uintptr(unsafe.Pointer(&acl)), 0, uintptr(unsafe.Pointer(&actual)))
	if result != 0 {
		return nil, syscall.Errno(result)
	}
	defer syscall.LocalFree(syscall.Handle(actual))
	same, _, _ := equalSID.Call(owner, uintptr(unsafe.Pointer(user.User.Sid)))
	var control uint16
	var revision uint32
	ok, _, callErr = getControl.Call(actual, uintptr(unsafe.Pointer(&control)), uintptr(unsafe.Pointer(&revision)))
	if ok == 0 {
		return nil, callErr
	}
	expectedACL, err := descriptorDACL(expected)
	if err != nil {
		return nil, err
	}
	if same == 0 || control&0x1000 == 0 || acl == nil || !bytes.Equal(aclBytes(acl), aclBytes(expectedACL)) {
		return nil, unsafeDir
	}
	keep = true
	return os.NewFile(uintptr(handle), path), nil
}

func openPrivateFile(dir *os.File, base string, create bool) (*os.File, error) {
	path := filepath.Join(dir.Name(), base)
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	access, mode := uint32(syscall.GENERIC_READ), uint32(syscall.OPEN_EXISTING)
	if create {
		access |= syscall.GENERIC_WRITE
		mode = syscall.OPEN_ALWAYS
	}
	handle, err := syscall.CreateFile(name, access, sharePrivate, nil, mode, openReparsePoint, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	var info syscall.ByHandleFileInformation
	err = syscall.GetFileInformationByHandle(handle, &info)
	if err != nil || info.FileAttributes&(syscall.FILE_ATTRIBUTE_DIRECTORY|reparsePoint) != 0 || info.NumberOfLinks != 1 {
		syscall.CloseHandle(handle)
		return nil, fmt.Errorf("unsafe private file %q", path)
	}
	return os.NewFile(uintptr(handle), path), nil
}

func tryLock(file *os.File) (bool, error) {
	var offset syscall.Overlapped
	ok, _, err := lockFileEx.Call(file.Fd(), 3, 0, 1, 0, uintptr(unsafe.Pointer(&offset)))
	if ok != 0 {
		return true, nil
	}
	if errors.Is(err, syscall.Errno(33)) { // ERROR_LOCK_VIOLATION
		return false, nil
	}
	return false, err
}

type basicJobLimits struct {
	perProcess, perJob           int64
	flags                        uint32
	minWorkingSet, maxWorkingSet uintptr
	activeProcessLimit           uint32
	affinity                     uintptr
	priority, scheduling         uint32
}

type jobLimits struct {
	basic      basicJobLimits
	ioCounters [6]uint64
	memory     [4]uintptr
}

type jobAccounting struct {
	times                                 [4]int64
	pageFaults, total, active, terminated uint32
}

func runCommand(args []string, _ *os.File, stopping <-chan os.Signal) (int, error) {
	executable, err := exec.LookPath(args[0])
	if err != nil {
		return 1, err
	}
	// CreateProcess accepts a native program and a Windows argv encoding.
	// Batch files require cmd.exe, so callers must supply a native entry point.
	executable, err = filepath.Abs(executable)
	if err != nil {
		return 1, err
	}
	if !strings.EqualFold(filepath.Ext(executable), ".exe") && !strings.EqualFold(filepath.Ext(executable), ".com") {
		return 1, errors.New("use a native executable or an explicit interpreter with argv")
	}
	application, err := syscall.UTF16PtrFromString(executable)
	if err != nil {
		return 1, err
	}
	escaped := make([]string, 0, len(args))
	for _, arg := range append([]string{executable}, args[1:]...) {
		escaped = append(escaped, syscall.EscapeArg(arg))
	}
	line, err := syscall.UTF16PtrFromString(strings.Join(escaped, " "))
	if err != nil {
		return 1, err
	}
	job, _, callErr := createJob.Call(0, 0)
	if job == 0 {
		return 1, callErr
	}
	defer syscall.CloseHandle(syscall.Handle(job))
	limits := jobLimits{basic: basicJobLimits{flags: 0x2000}} // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if ok, _, err := setJob.Call(job, 9, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits)); ok == 0 {
		return 1, err
	}
	const (
		jobListAttribute           = 0x0002000d // PROC_THREAD_ATTRIBUTE_JOB_LIST
		createSuspended            = 0x00000004
		extendedStartupInfoPresent = 0x00080000
	)
	var attributeSize uintptr
	// The first call reports the required size and is expected to fail.
	initializeAttributes.Call(0, 1, 0, uintptr(unsafe.Pointer(&attributeSize)))
	if attributeSize == 0 {
		return 1, errors.New("cannot size process startup attributes")
	}
	// The list must be naturally aligned and live through DeleteProcThreadAttributeList.
	align := unsafe.Sizeof(uintptr(0))
	attributes := make([]uintptr, (attributeSize+align-1)/align)
	list := unsafe.Pointer(&attributes[0])
	if ok, _, err := initializeAttributes.Call(uintptr(list), 1, 0, uintptr(unsafe.Pointer(&attributeSize))); ok == 0 {
		return 1, err
	}
	jobs := [1]syscall.Handle{syscall.Handle(job)}
	var pin runtime.Pinner
	pin.Pin(&jobs[0])
	defer pin.Unpin()
	defer func() {
		deleteAttributes.Call(uintptr(list))
		runtime.KeepAlive(&jobs)
		runtime.KeepAlive(attributes)
	}()
	if ok, _, err := updateAttribute.Call(uintptr(list), 0, jobListAttribute,
		uintptr(unsafe.Pointer(&jobs[0])), unsafe.Sizeof(jobs), 0, 0); ok == 0 {
		return 1, err
	}

	var startup struct {
		syscall.StartupInfo
		attributeList unsafe.Pointer
	}
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.Flags = syscall.STARTF_USESTDHANDLES
	startup.attributeList = list
	current, err := syscall.GetCurrentProcess()
	if err != nil {
		return 1, err
	}
	for _, stream := range []struct {
		file *os.File
		dest *syscall.Handle
	}{{os.Stdin, &startup.StdInput}, {os.Stdout, &startup.StdOutput}, {os.Stderr, &startup.StdErr}} {
		if err := syscall.DuplicateHandle(current, syscall.Handle(stream.file.Fd()), current, stream.dest, 0, true, syscall.DUPLICATE_SAME_ACCESS); err != nil {
			return 1, err
		}
		defer syscall.CloseHandle(*stream.dest)
	}
	var process syscall.ProcessInformation
	if err := syscall.CreateProcess(application, line, nil, nil, true, createSuspended|extendedStartupInfoPresent, nil, nil, &startup.StartupInfo, &process); err != nil {
		return 1, err
	}
	defer syscall.CloseHandle(process.Process)
	defer syscall.CloseHandle(process.Thread)
	if resumed, _, err := resumeThread.Call(uintptr(process.Thread)); uint32(resumed) == 0xffffffff {
		return 1, err
	}

	ticker := time.NewTicker(retryInterval)
	defer ticker.Stop()
	var accounting jobAccounting
	var stopped int
	for {
		if ok, _, err := queryJob.Call(job, 1, uintptr(unsafe.Pointer(&accounting)), unsafe.Sizeof(accounting), 0); ok == 0 {
			return 1, err
		}
		if accounting.active == 0 {
			break
		}
		select {
		case sig := <-stopping:
			stopped = signalCode(sig)
			if ok, _, err := terminateJob.Call(job, uintptr(stopped)); ok == 0 {
				return 1, err
			}
		case <-ticker.C:
		}
	}
	if stopped != 0 {
		return stopped, nil
	}
	var code uint32
	if err := syscall.GetExitCodeProcess(process.Process, &code); err != nil {
		return 1, err
	}
	return int(code), nil
}
