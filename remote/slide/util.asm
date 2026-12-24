; CRC-16-CCITT routines
; ============================================================================

; Update CRC with byte in A
; Trashes: A, HL, DE.  Preserves BC.
crc_update_a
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
        .4	RRCA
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
                JR      .out
.digit
                ADD	A, '0'
.out
                LD	E, A
                LD	C, C_WRITE
                CALL    BDOS
                RET

; ============================================================================
; print_user_msg - emit a $-terminated string to the user's console.
; DE = pointer to $-terminated string.
;
; For PC-driven users (original console = TTY, i.e. the serial UART), the
; message is sent directly via uart_tx. We must NOT route via BDOS/BIOS in
; this case: the MicroBeast BIOS's console-out path leaves the UART in a
; state that breaks subsequent flow control on this machine. Symptom: after
; the first BIOS-routed user message, Z80's RTS is deasserted (or AFE state
; is otherwise corrupted), PC's next write blocks on CTS, and both sides
; deadlock.
;
; For local-CRT users (original console != TTY) we still go through BDOS
; with the original IOBYTE so the message reaches their physical console.
; ============================================================================
print_user_msg
                ; CON=TTY ⇒ wire-direct via uart_tx (no BIOS, has 330ms timeout)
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
