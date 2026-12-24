; build_header_payload — construct "FILENAME.EXT\0" + 4-byte LE size in RXBUF
; Returns BC = payload length
; ============================================================================
build_header_payload
                LD	DE, RXBUF
                ; copy FCB name (8 bytes, strip trailing spaces)
                LD	HL, FCB + 1
                LD	B, 8
.bh_name
                LD	A, (HL)
                CP	' '
                JR	Z, .bh_name_done
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.bh_name

                JR	.bh_dot
.bh_name_done
                ; skip remaining spaces in name
.bh_dot
                ; check if extension has non-space chars
                LD	HL, FCB + 9
                LD	A, (HL)
                CP	' '
                JR	Z, .bh_no_ext

                ; add '.'
                LD	A, '.'
                LD	(DE), A
                INC	DE

                ; copy extension (up to 3 chars, strip trailing spaces)
                LD	B, 3
.bh_ext
                LD	A, (HL)
                CP	' '
                JR	Z, .bh_no_ext
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.bh_ext

.bh_no_ext
                ; null terminator
                XOR	A
                LD	(DE), A
                INC	DE

                ; 4-byte LE file size
                LD	HL, file_size
                LD	BC, 4
                LDIR

                ; BC = payload length = DE - RXBUF
                LD	HL, RXBUF
                EX	DE, HL
                OR	A
                SBC	HL, DE
                LD	B, H
                LD	C, L
                RET

; ============================================================================
; Print FCB filename (for status messages). Assembles "NAME.EXT\r\n$" into
; fname_buf and routes through print_user_msg so it follows the same
; wire-safe path (uart_tx for TTY users, BIOS for local-CRT users).
; ============================================================================
print_fcb_name
                LD	DE, fname_buf

                ; copy name (up to 8 chars, stop at first trailing space)
                LD	HL, FCB + 1
                LD	B, 8
.pn_name
                LD	A, (HL)
                CP	' '
                JR	Z, .pn_dot
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.pn_name

.pn_dot
                ; check extension
                LD	HL, FCB + 9
                LD	A, (HL)
                CP	' '
                JR	Z, .pn_done

                ; emit '.'
                LD	A, '.'
                LD	(DE), A
                INC	DE

                ; copy extension (up to 3 chars, stop at first trailing space)
                LD	B, 3
.pn_ext
                LD	A, (HL)
                CP	' '
                JR	Z, .pn_done
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.pn_ext

.pn_done
                ; append CRLF + '$' terminator
                LD	A, 13
                LD	(DE), A
                INC	DE
                LD	A, 10
                LD	(DE), A
                INC	DE
                LD	A, '$'
                LD	(DE), A

                LD	DE, fname_buf
                CALL	print_user_msg
                RET

fname_buf       DS	16

; ============================================================================
