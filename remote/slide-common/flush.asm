; Flush buffer to disk via CP/M sequential writes
; ============================================================================
flush_to_disk
                LD	HL, RXBUF
                LD	DE, (buf_used)

.write_loop
                LD	A, D
                OR	E
                RET	Z

                ; set DMA
                PUSH	DE
                PUSH	HL
                LD	D, H
                LD	E, L
                LD	C, F_SETDMA
                CALL	BDOS
                POP	HL
                POP	DE

                ; write one 128-byte record
                PUSH	HL
                PUSH	DE
                LD	A, (FCB + 32)
                PUSH	AF
                LD	DE, FCB
                LD	C, F_WRITE
                CALL	BDOS
                POP	BC
                POP	DE
                POP	HL

                OR	A
                JR	NZ, .write_err
                LD	A, (FCB + 32)
                CP	B
                JR	Z, .write_err

                LD	BC, 128
                ADD	HL, BC

                EX	DE, HL
                OR	A
                SBC	HL, BC
                JR	C, .write_done
                EX	DE, HL
                JR	.write_loop

.write_done
                OR	A
                RET

.write_err
                LD	DE, msg_err_disk
                CALL	print_user_msg
                SCF
                RET

; ============================================================================
