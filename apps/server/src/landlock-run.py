#!/usr/bin/env python3
# Runs a program unable to open, change, remove or rename the protected paths; everything else stays as it is.
# The service starts its SFTP server through this, so that the file panel cannot reach the service's own
# secrets, and Claude Code and the plugins (see confinement.ts), so that they cannot either. It uses Landlock,
# which the Linux kernel offers any process to restrict itself (5.13 and later, where enabled), and which
# Docker's default seccomp profile allows.
#
#   landlock-run.py --probe                          prints the Landlock ABI, or exits with 97 without it
#   landlock-run.py [RULE]... PROTECTED... -- PROGRAM ARGS...
#                                                    runs the program confined; PROGRAM is an absolute path
#
# A rule before the protected paths takes back part of them, or of the rest:
#   --open PATH       a path inside a protected one that stays open, as if it were not protected
#   --read-only PATH  a path that may be read, listed and run, but not changed
# The innermost of the paths named decides for what is inside it.
#
# Landlock only grants: a hierarchy allowed is allowed whole. So the tree is walked from / and every directory
# above a path named is split: each entry is given what it may do on its own, and a protected one is left out.
# Names may still be listed in it and below it, as a right given to a directory holds for all it contains. Such
# a directory takes no new entries, and one that appears in it later is out of reach until the program is started
# again: what is protected by default stays so. Symbolic links met on the way are not followed: what they point
# at is reached, or not, by its own place.
import ctypes
import os
import stat
import struct
import sys

UNAVAILABLE = 97
# The three Landlock system calls have these numbers on every architecture.
CREATE, ADD, RESTRICT = 444, 445, 446
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def call(*args):
    result = libc.syscall(*args)
    if result < 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    return result


def abi():
    return call(ctypes.c_long(CREATE), None, ctypes.c_size_t(0), ctypes.c_uint32(1))


def main():
    try:
        version = abi()
    except OSError as error:
        sys.stderr.write(f'Landlock unavailable: {error.strerror}\n')
        sys.exit(UNAVAILABLE)
    if sys.argv[1:] == ['--probe']:
        print(version)
        return
    split = sys.argv.index('--')
    # Each path named and what it is: protected, open or read-only.
    named = {}
    words = sys.argv[1:split]
    while words:
        word = words.pop(0)
        if word in ('--open', '--read-only'):
            named[os.path.realpath(words.pop(0))] = word[2:]
        else:
            named[os.path.realpath(word)] = 'protected'
    program = sys.argv[split + 1 :]
    # Every filesystem right this kernel knows, so that none stays unrestricted.
    handled = (1 << 13) - 1
    if version >= 2:
        handled |= 1 << 13  # REFER
    if version >= 3:
        handled |= 1 << 14  # TRUNCATE
    if version >= 5:
        handled |= 1 << 15  # IOCTL_DEV
    read_dir = 1 << 3
    # The rights a single file can be given: execute, write, read, truncate and device ioctl.
    file_rights = handled & (1 | 2 | 4 | (1 << 14) | (1 << 15))
    # What a path may do, by what it is and whether it is a directory.
    rights = {
        'open': (handled, file_rights),
        'read-only': (handled & (1 | 4 | read_dir), handled & (1 | 4)),
        'protected': (0, 0),
    }
    attribute = ctypes.create_string_buffer(struct.pack('Q', handled))
    ruleset = call(ctypes.c_long(CREATE), attribute, ctypes.c_size_t(8), ctypes.c_uint32(0))

    def add(path, rights):
        try:
            descriptor = os.open(path, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
        except OSError:
            return
        try:
            rule = ctypes.create_string_buffer(struct.pack('=Qi', rights, descriptor))
            call(ctypes.c_long(ADD), ctypes.c_int(ruleset), ctypes.c_int(1), rule, ctypes.c_uint32(0))
        finally:
            os.close(descriptor)

    # What the innermost path named at or above this one makes it; what none is named above is open.
    def kind(path):
        above = [name for name in named if path == name or path.startswith(name.rstrip('/') + '/')]
        return named[max(above, key=len)] if above else 'open'

    def allow(path, directory):
        what = kind(path)
        prefix = path.rstrip('/') + '/'
        if not directory or not any(name.startswith(prefix) for name in named):
            given = rights[what][0 if directory else 1]
            if given:
                add(path, given)
            return
        if what != 'protected':
            add(path, read_dir)
        try:
            names = os.listdir(path)
        except OSError:
            return
        for name in names:
            entry = prefix + name
            try:
                mode = os.lstat(entry).st_mode
            except OSError:
                continue
            if not stat.S_ISLNK(mode):
                allow(entry, stat.S_ISDIR(mode))

    if named.get('/') == 'protected':
        sys.exit('Refusing to protect /')
    allow('/', True)
    # Landlock needs this without privileges; the service's container sets it already.
    libc.prctl(38, 1, 0, 0, 0)
    call(ctypes.c_long(RESTRICT), ctypes.c_int(ruleset), ctypes.c_uint32(0))
    os.close(ruleset)
    os.execv(program[0], program)


main()
