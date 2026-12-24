; Parse filename from RXBUF into CP/M FCB at 0x005C
; Expects null-terminated "FILENAME.EXT" at RXBUF
; ============================================================================
parse_filename
                ; clear FCB
                LD	HL, FCB
                LD	DE, FCB + 1
                LD	BC, 35
                LD	(HL), 0
                LDIR

                ; set drive to default (0)
                XOR	A
                LD	(FCB), A

                ; copy name (up to 8 chars before '.')
                LD	HL, RXBUF
                LD	DE, FCB + 1
                LD	B, 8
.copy_name
                LD	A, (HL)
                OR	A
                JR	Z, .pad_name
                CP	'.'
                JR	Z, .do_ext
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.copy_name
                ; skip to '.' if name was 8 chars
.find_dot
                LD	A, (HL)
                OR	A
                JR	Z, .pad_done
                CP	'.'
                JR	Z, .do_ext
                INC	HL
                JR	.find_dot

.pad_name
                LD	A, ' '
.pad_loop
                LD	(DE), A
                INC	DE
                DJNZ	.pad_loop
                JR	.pad_done

.do_ext
                PUSH	HL
                LD	HL, FCB + 9
                OR	A
                SBC	HL, DE
                LD	B, L
                POP	HL
                LD	A, B
                OR	A
                JR	Z, .ext_start
.pad_n
                LD	A, ' '
                LD	(DE), A
                INC	DE
                DJNZ	.pad_n

.ext_start
                INC	HL
                LD	DE, FCB + 9
                LD	B, 3
.copy_ext
                LD	A, (HL)
                OR	A
                JR	Z, .pad_ext
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.copy_ext
                JR	.pad_done

.pad_ext
                LD	A, ' '
.pad_ext_loop
                LD	(DE), A
                INC	DE
                DJNZ	.pad_ext_loop

.pad_done
                ; store file size (4 bytes after the null terminator)
                LD	HL, RXBUF
.find_null
                LD	A, (HL)
                INC	HL
                OR	A
                JR	NZ, .find_null
                LD	DE, file_size
                LD	BC, 4
                LDIR

                OR	A
                RET

file_size       DW	0, 0

; ============================================================================
; File creation / close (receive mode)
; ============================================================================
create_file
                LD	DE, FCB
                LD	C, F_DELETE
                CALL	BDOS
                LD	DE, FCB
                LD	C, F_CREATE
                CALL	BDOS
                CP	0xFF
                JR	Z, .create_err
                OR	A
                RET
.create_err
                SCF
                RET

close_file
                LD	DE, FCB
                LD	C, F_CLOSE
                CALL	BDOS
                RET

; ============================================================================
