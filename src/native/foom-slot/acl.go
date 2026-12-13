package main

import "encoding/binary"

// Darwin sys/attr.h and sys/kauth.h. A single variable attribute follows
// the total size word and its attrreference_t. kauth_filesec has a magic
// word, two GUIDs, the ACL count and flags, then GUID/flags/rights per ACE.
const (
	attrHeaderSize    = 12
	filesecHeaderSize = 44
	filesecMagic      = 0x012cc16d
	aceSize           = 24
	aceKindMask       = 0xf
	aceDeny           = 2
	maxEntries        = 128
	maxACLResult      = attrHeaderSize + filesecHeaderSize + maxEntries*aceSize
)

// Read the size first. Request the full size again on the second call so
// growth cannot turn a truncated result into an apparently safe ACL.
func checkDarwinACL(read func([]byte) bool) bool {
	var header [attrHeaderSize]byte
	if !read(header[:]) {
		return false
	}
	size := binary.NativeEndian.Uint32(header[:])
	if size < attrHeaderSize || size > maxACLResult {
		return false
	}
	data := make([]byte, size)
	return read(data) && validDarwinACL(data)
}

func validDarwinACL(data []byte) bool {
	word := binary.NativeEndian.Uint32
	if len(data) < attrHeaderSize || len(data) > maxACLResult ||
		word(data) != uint32(len(data)) || word(data[4:]) != 8 ||
		word(data[8:]) != uint32(len(data)-attrHeaderSize) {
		return false
	}
	security := data[attrHeaderSize:]
	if len(security) == 0 {
		return true
	}
	if len(security) < filesecHeaderSize || word(security) != filesecMagic {
		return false
	}
	count := word(security[36:])
	if count > maxEntries || len(security) != filesecHeaderSize+int(count)*aceSize {
		return false
	}
	for entries := security[filesecHeaderSize:]; len(entries) > 0; entries = entries[aceSize:] {
		if word(entries[16:])&aceKindMask != aceDeny {
			return false
		}
	}
	return true
}
