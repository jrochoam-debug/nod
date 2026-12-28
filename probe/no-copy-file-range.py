import ctypes, os, struct, sys

libc = ctypes.CDLL(None, use_errno=True)
rules = b"".join(
    struct.pack("HBBI", *rule)
    for rule in [(0x20, 0, 0, 0), (0x15, 0, 1, 326), (0x06, 0, 0, 0x00050000 | 22), (0x06, 0, 0, 0x7FFF0000)]
)
buffer = ctypes.create_string_buffer(rules)


class Program(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


program = Program(4, ctypes.addressof(buffer))
if libc.prctl(38, 1, 0, 0, 0) or libc.prctl(22, 2, ctypes.byref(program), 0, 0):
    sys.exit(f"seccomp failed: {os.strerror(ctypes.get_errno())}")
os.execv(sys.argv[1], sys.argv[1:])
