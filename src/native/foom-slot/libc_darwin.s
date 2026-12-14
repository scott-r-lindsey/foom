#include "textflag.h"

TEXT openAtTrampoline<>(SB), NOSPLIT, $0-0
	JMP libc_openat(SB)
GLOBL ·openAtAddress(SB), RODATA, $8
DATA ·openAtAddress(SB)/8, $openAtTrampoline<>(SB)

TEXT mkdirAtTrampoline<>(SB), NOSPLIT, $0-0
	JMP libc_mkdirat(SB)
GLOBL ·mkdirAtAddress(SB), RODATA, $8
DATA ·mkdirAtAddress(SB)/8, $mkdirAtTrampoline<>(SB)

TEXT ioctlTrampoline<>(SB), NOSPLIT, $0-0
	JMP libc_ioctl(SB)
GLOBL ·ioctlAddress(SB), RODATA, $8
DATA ·ioctlAddress(SB)/8, $ioctlTrampoline<>(SB)

TEXT getattrlistTrampoline<>(SB), NOSPLIT, $0-0
	JMP libc_getattrlist(SB)
GLOBL ·getattrlistAddress(SB), RODATA, $8
DATA ·getattrlistAddress(SB)/8, $getattrlistTrampoline<>(SB)

TEXT fcntlTrampoline<>(SB), NOSPLIT, $0-0
	JMP libc_fcntl(SB)
GLOBL ·fcntlAddress(SB), RODATA, $8
DATA ·fcntlAddress(SB)/8, $fcntlTrampoline<>(SB)
