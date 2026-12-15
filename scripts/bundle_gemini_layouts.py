"""Verified desktop language server layouts and role adapters. No runtime assembler needed."""

# File-backed executable alignment padding, then (RVA, size, sha256) for
# model_config.GetModelInfoFromKeyWithContext and planexecute.phaseTool.executionConfig-fm.
LAYOUTS = {
    ('darwin', 'arm64', '2.38.0'): (0x7E8D840,
        (0xC99100, 0x180, "3997af435a9997870d34e5d1b163316969972079821996b79a2c6386d4de6b1e"),
        (0x1D120E0, 0xA0, "8bf549f04d5f6c90fed27d4d45edeec0e181df2701de6ad8d8aff7eead028053"),
    ),
    ('darwin', 'arm64', '2.39.0'): (0x80C85C0,
        (0xCBF620, 0x180, "cc9b1f34a62739bbc98925b21cdb7a81d9d813a2555a13e55d5be6afc8a4a3e6"),
        (0x1C90E30, 0xA0, "b7a5d6f03533f9af33506f08b21af70b2eade2bd9a168f9dfb273ca412ee960c"),
    ),
    ('darwin', 'arm64', '2.40.0'): (0x84A2C00,
        (0x11151B0, 0x180, "886bd5ee0ab103b4d600f5c1809ab8c0d3984d7ab7d2b88a79ed8409e2ec85d2"),
        (0x2753B80, 0xA0, "7067cee15971081d1ed83d41ba48657b5323f93082951fb996660ce46851cb19"),
    ),
    # The last compressed __unwind_info page has no encodings after its
    # 176 entries. Its unused tail spans 0x8882E98..0x8883BCC.
    ('darwin', 'arm64', '2.41.1'): (0x8883000,
        (0x1174370, 0x180, "e16a46e8c4e5ecae245bc1520af444da8a35d91c3f7ff77040eac05e57cfba2f"),
        (0x28329A0, 0xA0, "9341b57eeab260d01c09e83f37fc63091125a048c8e55618d9f7a7b48118b854"),
    ),
    ('darwin', 'x64', '2.38.0'): (0xA27E440,
        (0xD778A0, 0x180, "7a77e2ff94440433eea77ee2ff5f9527520457a8358eeab86fb038867ebd1f14"),
        (0x20A4AA0, 0x80, "ce0caa0e3b3ac3d5629d78de8edbd73f93ff0e655be9f845175c75c6e2ee1143"),
    ),
    ('darwin', 'x64', '2.39.0'): (0xA54EA00,
        (0xDA2B60, 0x180, "8e9d893a96bfbd2c7bce835472f7d03d7b8d8f30e23ee523345277d520b5f760"),
        (0x2000920, 0x80, "072a7ffcd1842627ab735a4f366a191366f0375caadc2fe2d76e77425b9461ae"),
    ),
    ('darwin', 'x64', '2.40.0'): (0x8DC1100,
        (0x12822A0, 0x180, "e54c0d4fdd06290d58cf96092cd7223a67fbbadae667cf116e234d38f1e6aa1b"),
        (0x2D2CCA0, 0x80, "f6708ea44765cc88a7b5eeb64d000cebb8bdf03fdfde397f56d773333617bdb1"),
    ),
    ('darwin', 'x64', '2.41.1'): (0x920E740,
        (0x12EBF60, 0x180, "603671f8d1a50721c840a7341c05183ec3102389fff6a4e95ad3adde2a4fe11c"),
        (0x2E36620, 0x80, "d0cc8d61baf54977376f190dbaa17e31b36656ef10210ea852ed630d967b657c"),
    ),
    ('linux', 'arm64', '2.39.0'): (0x5D55C00,
        (0x6894220, 0x180, "2320fe36f6cf1c9b3d8b72c5266dbc0a57c757513ad477f852c6776e36dfcb3a"),
        (0x78A13F0, 0xA0, "c31c236b1e6aeaeacf077268b6fa1abae9cb276385ad883706b027a2cf1b957b"),
    ),
    ('linux', 'arm64', '2.40.0'): (0x5F49D00,
        (0x6FBFCF0, 0x180, "483880fb92b02298f9157bbd5a2eaf6c26fc071db0994ead4bdb76566fe8aa70"),
        (0x855F950, 0xA0, "99194880cf6cb0916a7e75c13354839982ac07fd889dd159a48138f2c0bd486a"),
    ),
    ('linux', 'arm64', '2.41.1'): (0x647BE00,
        (0x7556AF0, 0x180, "8465d82eb2fbc3893139d4c49d02165e235f5fc4392b12da9a3a86726fb849e3"),
        (0x8CCED30, 0xA0, "cdedd071aa8ec0a10f8715817fad121ca4eea144d56df5668a84e361aada82b6"),
    ),
    ('linux', 'x64', '2.38.0'): (0x5C87800,
        (0x68A4000, 0x180, "d5476d943eb37f80a4a8f87b91cdcc477b3d9ce2ed729d16c31a4c63572c415e"),
        (0x7C14520, 0x80, "8744c7bad8d1bc24d7bc8acdb802f6a85ab56aed951dd728fe067674d5083a13"),
    ),
    ('linux', 'x64', '2.39.0'): (0x5DF3940,
        (0x6A35240, 0x180, "51cdcd6e841c87fa97b1521457bf56720522dedd18518361f36b2138c941d30c"),
        (0x7CD5CE0, 0x80, "09aef22a041413ea948ef0a754a522241ba3833fb6dbea75a7cda7be49b10ca0"),
    ),
    ('linux', 'x64', '2.40.0'): (0x5FED940,
        (0x71EFA80, 0x180, "756aafdd47d0e00fb65618e18063b7f2afa2fe09fd744de2295ce76015261d55"),
        (0x8C03F80, 0x80, "cefc266a0c3d36b4056e3547cdddc7bc015171a5b57dbb49250eb730b84c8017"),
    ),
    ('linux', 'x64', '2.41.1'): (0x6528E00,
        (0x779B380, 0x180, "c03cacccf4eba19fbe407f090255963f688d9280aa8c49ebded701ea3208a3d6"),
        (0x93C5C80, 0x80, "e31c6fe83fe2f78c151a2e4f475abd0a87a6a5af72e7735178393cd8d4e308a7"),
    ),
    ('win32', 'arm64', '2.39.0'): (0x3B0AC70,
        (0xEC1D10, 0x180, "063744f8d584a89b1e04fc651336d003867c4aa72726497bceae89d5dce8170f"),
        (0x1F47A10, 0xA0, "65c3f29cfc9343f45ac505634909fa7970e8dffda678e57ac17d9ba0e9fb3d8e"),
    ),
    ('win32', 'arm64', '2.40.0'): (0x3D6F8B0,
        (0x1302D10, 0x180, "03679ef3546c52933e55f7036438b159ba640811e694ad027d9aa00b24eed12c"),
        (0x2A35750, 0xA0, "cd8bfa106c7b651c10a12ec59daf881e4c912db2b2dbf2a930a3da6d1152c00b"),
    ),
    ('win32', 'arm64', '2.41.1'): (0x3F5867C,
        (0x13780A0, 0x180, "d5bc5f65f1a0d9329c284af7d35c7a632f166ed909260360df5d7ff6fe563e5a"),
        (0x2B224C0, 0xA0, "19fd66e1d6fe9587161cdb5c196012189e9004f902058e5e10bb782c0604b044"),
    ),
    ('win32', 'x64', '2.38.0'): (0x4186E78,
        (0xF55B00, 0x180, "47833f71520768565e758360a8f648fc91e0ffe63ede23515d4eb02eb489a8d9"),
        (0x2328780, 0x80, "af0990c8c0f827506d90aa325511cd8b7138be0b338ea72544afa76bda49c020"),
    ),
    ('win32', 'x64', '2.39.0'): (0x42C46E6,
        (0xF85960, 0x180, "7422d1c6b924b4e88afd13c9f7a7eaaa64c73bd854db1a5dd9857b1d4e08d876"),
        (0x228B900, 0x80, "c9297cfe36b8094bc15aeb6fbb5edc2630c038bf10df674d1f09ea8eec801b3b"),
    ),
    ('win32', 'x64', '2.40.0'): (0xDA3B2D0,
        (0x14541E0, 0x180, "3e7a426dac00eb0623a36b886a5cb926ac03e5bd2d770c6b1aa16aca308a3d84"),
        (0x2FD5720, 0x80, "d5b64a05c74074ab926a4668b912f1a0b28aeccf03f4b277cdb47a2b49d3fae1"),
    ),
    ('win32', 'x64', '2.41.1'): (0x4818A48,
        (0x14D2940, 0x180, "931e292859b4cd8ee29533a717f89e12d22bd16fa84ac53b1a68aebb65397752"),
        (0x30EE820, 0x80, "c37b77819f297f9c7d6b22de4c1bff85524ac462b43e297b8cf93feebd9e3f21"),
    ),
}


ARM64 = bytes.fromhex(
    # Keep the phase marker in history. Only the lookup sees BYOM (326).
    "e29b80b9"             # 000  ldrsw x2,[sp,#0x98]
    "c6288052"             # 004  mov w6,#326
    "2688a972"             # 008  movk w6,#0x4c41,lsl #16
    "5f00066b"             # 00c  cmp w2,w6
    "c6288052"             # 010  mov w6,#326
    "c200821a"             # 014  csel w2,w6,w2,eq
    "1f2003d5"             # 018  return branch (relocated at build time)
    # Record the override, old modelName and incoming vertexModelId pointers.
    "210300f9"             # 01c  str x1,[x25]
    "e6031faa"             # 020  mov x6,xzr
    "e7031faa"             # 024  mov x7,xzr
    "610000b4"             # 028  cbz x1,1f
    "261c40f9"             # 02c  ldr x6,[x1,#0x38]
    "275c40f9"             # 030  ldr x7,[x1,#0xb8]
    "269f00a9"             # 034  stp x6,x7,[x25,#8]
    # Accept only the private executor and a local Gemini REST descriptor.
    "854040b9"             # 038  ldr w5,[x4,#0x40]
    "c6288052"             # 03c  mov w6,#326
    "2688a972"             # 040  movk w6,#0x4c41,lsl #16
    "bf00066b"             # 044  cmp w5,w6
    "41060054"             # 048  b.ne clear
    "853040f9"             # 04c  ldr x5,[x4,#0x60]
    "050600b4"             # 050  cbz x5,clear
    "a69c4ba9"             # 054  ldp x6,x7,[x5,#0xb8]
    "ffdc00f1"             # 058  cmp x7,#55
    "a3050054"             # 05c  b.lo clear
    "c80040f9"             # 060  ldr x8,[x6]
    "a9050058"             # 064  ldr x9,magic
    "1f0109eb"             # 068  cmp x8,x9
    "21050054"             # 06c  b.ne clear
    "c80840b9"             # 070  ldr w8,[x6,#8]
    "69050018"             # 074  ldr w9,magic2
    "1f01096b"             # 078  cmp w8,w9
    "a1040054"             # 07c  b.ne clear
    "c8304039"             # 080  ldrb w8,[x6,#12]
    "1fbd0071"             # 084  cmp w8,#47
    "41040054"             # 088  b.ne clear
    "c8d040f8"             # 08c  ldr x8,[x6,#13]
    "a9040058"             # 090  ldr x9,local
    "1f0109eb"             # 094  cmp x8,x9
    "c1030054"             # 098  b.ne clear
    "c8504178"             # 09c  ldrh w8,[x6,#21]
    "29e68552"             # 0a0  mov w9,#0x2f31
    "1f01096b"             # 0a4  cmp w8,w9
    "41030054"             # 0a8  b.ne clear
    "e74000d1"             # 0ac  sub x7,x7,#16
    "c800078b"             # 0b0  add x8,x6,x7
    "49018052"             # 0b4  mov w9,#10
    "ea031f2a"             # 0b8  mov w10,wzr
    "eb031f2a"             # 0bc  mov w11,wzr
    "0c018052"             # 0c0  mov w12,#8
    # Read the last 16 bytes as two independent eight-digit decimal budgets.
    "0d014039"             # 0c4  ldrb w13,[x8]
    "0e214039"             # 0c8  ldrb w14,[x8,#8]
    "adc10051"             # 0cc  sub w13,w13,#48
    "cec10051"             # 0d0  sub w14,w14,#48
    "bf250071"             # 0d4  cmp w13,#9
    "c299497a"             # 0d8  ccmp w14,#9,#2,ls
    "a8010054"             # 0dc  b.hi clear
    "4a35091b"             # 0e0  madd w10,w10,w9,w13
    "6b39091b"             # 0e4  madd w11,w11,w9,w14
    "08050091"             # 0e8  add x8,x8,#1
    "8c050071"             # 0ec  subs w12,w12,#1
    "a1feff54"             # 0f0  b.ne loop
    "c9288052"             # 0f4  mov w9,#326
    "a90800b9"             # 0f8  str w9,[x5,#8]
    "a69c03a9"             # 0fc  stp x6,x7,[x5,#0x38]
    "aa1400b9"             # 100  str w10,[x5,#0x14]
    "ab7000b9"             # 104  str w11,[x5,#0x70]
    "bf4c00f9"             # 108  str xzr,[x5,#0x98]
    "02000014"             # 10c  b done
    # All other models follow native override cleanup.
    "9f3000f9"             # 110  str xzr,[x4,#0x60]
    # Resume the native completion cleanup.
    "1f2003d5"             # 114  return branch (relocated at build time)
    # Loopback prefix constants.
    "67656d696e692d61"     # 118  .ascii "gemini-a"
    "70693a2f"             # 120  .ascii "pi:/"
    "3132372e302e302e"     # 124  .ascii "127.0.0."
)


X64 = bytes.fromhex(
    # Keep the phase marker in history. Only the lookup sees BYOM (326).
    "8b8c2490000000"       # 000  mov ecx, [rsp+0x90]
    "81f94601414c"         # 007  cmp ecx,0x4c410146
    "7503"                 # 00d  jne 1f
    "0fb7c9"               # 00f  movzx ecx,cx
    "0000000000"           # 012  return branch (relocated at build time)
    # Record the override, old modelName and incoming vertexModelId pointers.
    "49890b"               # 017  mov [r11],rcx
    "31f6"                 # 01a  xor esi,esi
    "31ff"                 # 01c  xor edi,edi
    "4885c9"               # 01e  test rcx,rcx
    "740b"                 # 021  jz 1f
    "488b7138"             # 023  mov rsi,[rcx+0x38]
    "488bb9b8000000"       # 027  mov rdi,[rcx+0xb8]
    "49897308"             # 02e  mov [r11+8],rsi
    "49897b10"             # 032  mov [r11+16],rdi
    # Accept only the private executor and a local Gemini REST descriptor.
    "817a404601414c"       # 036  cmp dword ptr [rdx+0x40],0x4c410146
    "0f85c8000000"         # 03d  jne Lclear
    "488b4a60"             # 043  mov rcx,[rdx+0x60]
    "4885c9"               # 047  test rcx,rcx
    "0f84bb000000"         # 04a  jz Lclear
    "488bb1b8000000"       # 050  mov rsi,[rcx+0xb8]
    "488bb9c0000000"       # 057  mov rdi,[rcx+0xc0]
    "4883ff37"             # 05e  cmp rdi,55
    "0f82a3000000"         # 062  jb Lclear
    "49b867656d696e692d61" # 068  movabs r8,0x612d696e696d6567
    "4c3906"               # 072  cmp [rsi],r8
    "0f8590000000"         # 075  jne Lclear
    "817e0870693a2f"       # 07b  cmp dword ptr [rsi+8],0x2f3a6970
    "0f8583000000"         # 082  jne Lclear
    "807e0c2f"             # 088  cmp byte ptr [rsi+12],47
    "757d"                 # 08c  jne Lclear
    "49b83132372e302e302e" # 08e  movabs r8,0x2e302e302e373231
    "4c39460d"             # 098  cmp [rsi+13],r8
    "756d"                 # 09c  jne Lclear
    "66817e15312f"         # 09e  cmp word ptr [rsi+21],0x2f31
    "7565"                 # 0a4  jne Lclear
    "4883ef10"             # 0a6  sub rdi,16
    "4c8d043e"             # 0aa  lea r8,[rsi+rdi]
    "4531c9"               # 0ae  xor r9d,r9d
    "4531d2"               # 0b1  xor r10d,r10d
    "41bb08000000"         # 0b4  mov r11d,8
    # Read the last 16 bytes as two independent eight-digit decimal budgets.
    "410fb618"             # 0ba  movzx ebx,byte ptr [r8]
    "83eb30"               # 0be  sub ebx,48
    "83fb09"               # 0c1  cmp ebx,9
    "7745"                 # 0c4  ja Lclear
    "456bc90a"             # 0c6  imul r9d,r9d,10
    "4101d9"               # 0ca  add r9d,ebx
    "410fb65808"           # 0cd  movzx ebx,byte ptr [r8+8]
    "83eb30"               # 0d2  sub ebx,48
    "83fb09"               # 0d5  cmp ebx,9
    "7731"                 # 0d8  ja Lclear
    "456bd20a"             # 0da  imul r10d,r10d,10
    "4101da"               # 0de  add r10d,ebx
    "49ffc0"               # 0e1  inc r8
    "41ffcb"               # 0e4  dec r11d
    "75d1"                 # 0e7  jne Lloop
    "c7410846010000"       # 0e9  mov dword ptr [rcx+8],326
    "48897138"             # 0f0  mov [rcx+0x38],rsi
    "48897940"             # 0f4  mov [rcx+0x40],rdi
    "44894914"             # 0f8  mov [rcx+0x14],r9d
    "44895170"             # 0fc  mov [rcx+0x70],r10d
    "66440fd6b998000000"   # 100  movq [rcx+0x98],xmm15
    "eb06"                 # 109  jmp Ldone
    # All other models follow native override cleanup.
    "66440fd67a60"         # 10b  movq [rdx+0x60],xmm15
    # Resume the native completion cleanup.
    "4889d1"               # 111  mov rcx,rdx
    "0000000000"           # 114  return branch (relocated at build time)
)
