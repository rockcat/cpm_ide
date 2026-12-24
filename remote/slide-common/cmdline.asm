; Command-line parsing
; ============================================================================
; Parse command tail at 0x0080.
; No args or "R" → receive mode (mode=0)
; "S FILE.EXT"   → send mode (mode=1), filename copied to send_fname
; ============================================================================
parse_cmdline
                LD	A, (CMDTAIL)    ; length byte
                OR	A
                RET	Z               ; no args → receive mode (mode already 0)

                ; skip leading spaces
                LD	HL, CMDTEXT
                LD	B, A            ; B = remaining chars
.skip_spaces
                LD	A, (HL)
                CP	' '
                JR	NZ, .got_char
                INC	HL
                DJNZ	.skip_spaces
                RET                 ; all spaces → receive mode

.got_char
                ; check for 'R' or 'r'
                CP	'R'
                RET	Z               ; explicit receive mode
                CP	'r'
                RET	Z

                ; check for 'S' or 's'
                CP	'S'
                JR	Z, .send_mode
                CP	's'
                JR	Z, .send_mode

                ; unknown → receive mode
                RET

.send_mode
                LD	A, 1
                LD	(mode), A
                INC	HL
                DEC	B
                RET	Z               ; "S" with no filename — error handled later

                ; skip spaces before filename
.skip_sp2
                LD	A, (HL)
                CP	' '
                JR	NZ, .got_fname
                INC	HL
                DJNZ	.skip_sp2
                RET                 ; "S " with no filename

.got_fname
                ; copy remaining command tail (all filenames) to safe buffer
                ; HL = pointer to first filename char, B = remaining chars
                LD	DE, cmdtail_buf
.copy_tail
                LD	A, (HL)
                LD	(DE), A
                INC	HL
                INC	DE
                DJNZ	.copy_tail
                XOR	A
                LD	(DE), A         ; null terminate
                ; init pointer to start of buffer
                LD	HL, cmdtail_buf
                LD	(cmdtail_pos), HL
                RET

mode            DB	0               ; 0=receive, 1=send
send_fname      DS	13              ; null-terminated filename for send mode
cmdtail_buf     DS	128             ; saved command tail (filenames)
cmdtail_pos     DW	0               ; current position in cmdtail_buf

; ============================================================================
; next_send_fname — extract next filename from cmdtail_buf into send_fname
; Returns: NZ if filename found, Z if no more filenames
; ============================================================================
next_send_fname
                LD	HL, (cmdtail_pos)
                ; skip spaces
.skip_sp
                LD	A, (HL)
                OR	A
                JR	Z, .no_more     ; end of buffer
                CP	' '
                JR	NZ, .got_name
                INC	HL
                JR	.skip_sp

.got_name
                ; copy filename to send_fname (max 12 chars)
                LD	DE, send_fname
                LD	C, 12
.copy_name
                LD	A, (HL)
                OR	A
                JR	Z, .name_done
                CP	' '
                JR	Z, .name_done
                LD	(DE), A
                INC	HL
                INC	DE
                DEC	C
                JR	NZ, .copy_name
                ; if we hit 12, skip remaining non-space chars
.skip_rest
                LD	A, (HL)
                OR	A
                JR	Z, .name_done
                CP	' '
                JR	Z, .name_done
                INC	HL
                JR	.skip_rest
.name_done
                LD	(cmdtail_pos), HL
                XOR	A
                LD	(DE), A         ; null terminate send_fname
                OR	1               ; set NZ — got a filename
                RET

.no_more
                XOR	A               ; set Z — no more filenames
                RET

; ============================================================================
