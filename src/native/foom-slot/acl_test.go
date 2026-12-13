package main

import (
	"encoding/binary"
	"testing"
)

func aclFixture(flags ...uint32) []byte {
	put := binary.NativeEndian.PutUint32
	data := make([]byte, 12+44+24*len(flags))
	put(data, uint32(len(data)))
	put(data[4:], 8)
	put(data[8:], uint32(len(data)-12))
	put(data[12:], 0x012cc16d)
	put(data[48:], uint32(len(flags)))
	for i, flag := range flags {
		put(data[56+i*24+16:], flag)
	}
	return data
}

func TestDarwinACLKinds(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flags []uint32
		want  bool
	}{
		{"empty", nil, true},
		{"deny", []uint32{2}, true},
		{"inherited deny", []uint32{2, 0x12}, true},
		{"permit", []uint32{1}, false},
		{"mixed", []uint32{2, 0x11}, false},
		{"unknown", []uint32{2, 0xf}, false},
		{"audit", []uint32{3}, false},
		{"zero", []uint32{0}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if validDarwinACL(aclFixture(tc.flags...)) != tc.want {
				t.Fatal("unexpected ACL decision")
			}
		})
	}
}

func TestDarwinACLBounds(t *testing.T) {
	put := binary.NativeEndian.PutUint32
	data := aclFixture(2)
	for i := 0; i < len(data); i++ {
		if validDarwinACL(data[:i]) {
			t.Fatalf("accepted truncation at %d", i)
		}
	}
	for _, tc := range []struct {
		name   string
		offset int
		value  uint32
	}{
		{"total", 0, 0}, {"offset", 4, 0xffffffff}, {"length", 8, 1}, {"magic", 12, 0},
		{"missing entry", 48, 2}, {"trailing entry", 48, 0}, {"invalid count", 48, 0xffffffff},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := aclFixture(2)
			put(bad[tc.offset:], tc.value)
			if validDarwinACL(bad) {
				t.Fatal("accepted malformed ACL")
			}
		})
	}
	flags := make([]uint32, 129)
	for i := range flags {
		flags[i] = 2
	}
	if !validDarwinACL(aclFixture(flags[:128]...)) || validDarwinACL(aclFixture(flags...)) {
		t.Fatal("incorrect ACL size limit")
	}
}

func TestDarwinACLReads(t *testing.T) {
	absent := make([]byte, 12)
	binary.NativeEndian.PutUint32(absent, 12)
	binary.NativeEndian.PutUint32(absent[4:], 8)
	deny := aclFixture(2)
	for _, tc := range []struct {
		name          string
		first, second []byte
		want          bool
	}{
		{"absent", absent, absent, true}, {"deny", deny, deny, true},
		{"size failure", nil, deny, false}, {"read failure", deny, nil, false},
		{"growth", deny, aclFixture(2, 1), false}, {"shrink", deny, absent, false},
		{"too short", make([]byte, 12), nil, false}, {"oversize", aclFixture(make([]uint32, 129)...), nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			got := checkDarwinACL(func(buf []byte) bool {
				calls++
				src := tc.first
				if calls == 2 {
					if len(buf) != len(tc.first) {
						t.Fatal("unexpected allocation")
					}
					src = tc.second
				}
				copy(buf, src)
				return src != nil
			})
			if got != tc.want {
				t.Fatal("unexpected ACL read result")
			}
		})
	}
}
