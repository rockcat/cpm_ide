; CRC-16-CCITT routines
; ============================================================================

; Set to 0 to build crc_update_a from the bit-by-bit reference algorithm
; instead of the CRC_TABLE lookup — no call sites need to change either way.
; TEMP: useful for ruling CRC_TABLE corruption in/out of a CRC-mismatch bug;
; flip back to 1 once done, the table version is ~10x faster per byte.
CRC_USE_TABLE   EQU	1

; Update CRC with byte in A
; Trashes: A, HL, DE (table version) / A, HL (bitwise version).  Preserves BC.
crc_update_a
    IF CRC_USE_TABLE
                PUSH	BC
                LD	B, A

                LD	A, (crc_val + 1)
                XOR	B
                LD	L, A
                LD	H, 0

                ADD	HL, HL
                LD	DE, CRC_TABLE
                ADD	HL, DE

                LD	A, (crc_val)
                XOR	(HL)
                LD	(crc_val + 1), A
                INC	HL
                LD	A, (HL)
                LD	(crc_val), A

                POP	BC
                RET
    ELSE
                ; --- bit-by-bit reference version, no CRC_TABLE dependency ---
                PUSH	BC
                LD	HL, (crc_val)     ; H = crc_val+1 (hi byte), L = crc_val (lo byte)
                XOR	H                 ; crc ^= (byte << 8) — only the hi byte changes
                LD	H, A

                LD	B, 8
.bit_loop
                SLA	L
                RL	H                 ; HL <<= 1 (16-bit); carry = old bit 15 of HL
                JR	NC, .no_xor
                LD	A, H
                XOR	0x10              ; poly 0x1021, high byte
                LD	H, A
                LD	A, L
                XOR	0x21              ; poly 0x1021, low byte
                LD	L, A
.no_xor
                DJNZ	.bit_loop

                LD	(crc_val), HL
                POP	BC
                RET
    ENDIF

; Build CRC-16-CCITT lookup table at CRC_TABLE (512 bytes)
init_crc_table
                LD	HL, CRC_TABLE
                LD	C, 0

.table_loop
                LD	A, C
                LD	D, A
                LD	E, 0

                LD	B, 8
.bit_loop
                LD	A, D
                AND	0x80
                JR	Z, .no_xor

                SLA	E
                RL	D
                LD	A, D
                XOR	0x10
                LD	D, A
                LD	A, E
                XOR	0x21
                LD	E, A
                JR	.next_bit

.no_xor
                SLA	E
                RL	D

.next_bit
                DJNZ	.bit_loop

                LD	(HL), D
                INC	HL
                LD	(HL), E
                INC	HL

                INC	C
                JR	NZ, .table_loop

                RET

; ============================================================================
; Print A as two hex digits
; ============================================================================
print_hex_a
                PUSH    AF
                RRCA
                RRCA
                RRCA
                RRCA
                AND     0xF
                CALL    .nibble
                POP	AF
                AND	0x0F
                CALL    .nibble
                RET
.nibble
                CP      10
                JR	C, .digit
                ADD	A, 'A' - 10
                JR      .ph_out
.digit
                ADD	A, '0'
.ph_out
                LD	E, A
                LD	C, C_WRITE
                CALL    BDOS
                RET

; ============================================================================
; print_user_msg - emit a $-terminated string to the user's console.
; DE = pointer to $-terminated string.
;
; For PC-driven users (original console = TTY), emit bytes via uart_tx so
; status text follows the same serial path as protocol traffic.
;
; For local-console users (original console != TTY), temporarily restore the
; original IOBYTE and route via BDOS so messages appear on their local CON.
; ============================================================================
print_user_msg
                ; CON=TTY ⇒ wire-direct via uart_tx
                LD	A, (iobyte_saved)
                AND	0x03            ; CON field (bits 0-1)
                JR	NZ, .via_bios

                PUSH	DE
.uart_loop
                LD	A, (DE)
                CP	'$'
                JR	Z, .uart_done
                CALL	uart_tx
                INC	DE
                JR	.uart_loop
.uart_done
                POP	DE
                RET

.via_bios
                ; Local-console user: route through BDOS with the user's
                ; original IOBYTE so it reaches their physical CON.
                LD	HL, IOBYTE
                LD	A, (HL)
                PUSH	AF              ; save current (redirect) value
                LD	A, (iobyte_saved)
                LD	(HL), A

                LD	C, C_WRITESTR
                CALL	BDOS

                POP	AF
                LD	HL, IOBYTE
                LD	(HL), A
                RET

; ============================================================================
