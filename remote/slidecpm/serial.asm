; CP/M BIOS serial initialisation
; Patch CALL targets for BIOS jump table functions: CONST, CONIN, CONOUT.
; ============================================================================
uart_init
                ; CP/M stores WBOOT jump target at 0x0001/0x0002.
                ; BIOS base = WBOOT - 3; jump table offsets are:
                ;   CONST=+6, CONIN=+9, CONOUT=+12
                LD	HL, (0x0001)      ; HL = WBOOT entry address
                DEC	HL
                DEC	HL
                DEC	HL               ; HL = BIOS base

                LD	DE, 6
                ADD	HL, DE           ; HL = CONST entry
                LD	(bios_const_call + 1), HL

                LD	DE, 3
                ADD	HL, DE           ; HL = CONIN entry
                LD	(bios_conin_call + 1), HL

                ADD	HL, DE           ; HL = CONOUT entry
                LD	(bios_conout_call + 1), HL

                RET

bios_const_call
                CALL	0
                RET

bios_conin_call
                CALL	0
                RET

bios_conout_call
                CALL	0
                RET

; ============================================================================
; Serial primitives via CP/M BIOS
; ============================================================================

; Receive a single byte (blocking)
uart_rx
                CALL	bios_const_call
                OR	A
                JR	Z, uart_rx
                CALL	bios_conin_call
                RET

; Receive byte with timeout (~2s at 8MHz)
; Returns: A = byte, carry clear on success; carry set on timeout
; Trashes: B (outer), D (inner)
uart_rx_timeout
                LD	B, 0
.outer
                LD	D, 0
.inner
                CALL	bios_const_call
                OR	A
                JR	NZ, .got_byte
                DEC	D
                JR	NZ, .inner
                DEC	B
                JR	NZ, .outer
                SCF
                RET
.got_byte
                CALL	bios_conin_call
                OR	A                 ; clear carry
                RET

; Send a single byte via CP/M BIOS CONOUT
; A = byte to send.  Preserves all registers.
uart_tx
                PUSH	AF
                PUSH	BC
                LD	C, A
                CALL	bios_conout_call
                XOR	A
                LD	(tx_fail), A
                POP	BC
                POP	AF
                RET

tx_fail         DB	0

; Drain any pending serial input bytes
uart_flush_rx
.flush_loop
                CALL	bios_const_call
                OR	A
                RET	Z
                CALL	bios_conin_call
                JR	.flush_loop

; ============================================================================
