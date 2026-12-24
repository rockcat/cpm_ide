; RECEIVE SESSION (multi-file)
; Handshake: wait for sender's RDY, echo RDY back.
; Then loop: receive header → create file → recv_file → close file.
; FIN received instead of SOF → send FIN, exit.
; ============================================================================
recv_session
                ; reset cancel state for fresh session, then emit wakeup
                ; signature so the host knows SLIDE.COM is alive (v0.2.1 §1)
                XOR	A
                LD	(can_initiated), A
                CALL	send_wakeup

                ; --- Handshake: wait for PC's RDY, echo back ---
                LD	E, 15           ; ~30s (15 × ~2s timeout)
.wait_pc
                CALL	uart_rx_timeout
                JR	C, .wait_retry
                CP	CTRL_RDY
                JR	Z, .pc_ready
                CP	CTRL_CAN
                JR	Z, .got_can_hs
                ; not RDY — ignore and keep waiting
                JR	.wait_pc

.wait_retry
                DEC	E
                JR	NZ, .wait_pc
                ; gave up — PC never sent RDY during the handshake window
                LD	DE, msg_err_handshake
                CALL	print_user_msg
                RET

.got_can_hs
                CALL	respond_to_cancel
                LD	DE, msg_cancelled
                CALL	print_user_msg
                RET

.pc_ready
                ; echo RDY back to confirm
                CALL	send_rdy
                CALL	uart_flush_rx

                ; --- File receive loop ---
                ; Wait for SOF (new file header) or FIN (session end).
                ; Discriminate here so BDOS calls can't clobber the byte.
.file_loop
                CALL	uart_rx_timeout
                JR	C, .file_loop   ; timeout — keep waiting
                CP	CTRL_FIN
                JR	Z, .got_fin
                CP	CTRL_CAN
                JR	Z, .got_can_session
                CP	SOF
                JR	NZ, .file_loop  ; ignore stray bytes

                ; SOF received — receive rest of header frame
                LD	HL, RXBUF
                CALL	recv_frame.after_sof
                JR	C, .err_header

                ; parse filename from header payload
                CALL	parse_filename

                ; create output file
                CALL	create_file
                JR	C, .err_file

                ; ACK header (seq 0)
                LD	A, 0
                CALL	send_ack

                ; receive file data
                CALL	recv_file
                PUSH	AF              ; save error flag

                ; close file (always, even on error)
                CALL	close_file

                POP	AF
                JR	C, .file_error  ; recv_file failed — exit session

                ; reset state for next file
                LD	A, 1
                LD	(expected_seq), A
                LD	HL, RXBUF
                LD	(buf_ptr), HL
                LD	HL, 0
                LD	(buf_used), HL
                XOR	A
                LD	(retry_count), A

                JR	.file_loop

.got_fin
                ; Print the session-complete message BEFORE echoing FIN.
                ; PC closes the serial port the instant it sees our FIN echo
                ; (slide-py's `ser.close()` immediately after the FIN exchange),
                ; which drops RTS → CTS goes low at our UART → AFE blocks
                ; transmission → BIOS console output (no timeout) would hang
                ; forever on LSR_THRE. PC's recv_control already skips
                ; non-control bytes, so the text is harmless on the wire.
                LD	DE, msg_done_session
                CALL	print_user_msg

                ; echo FIN back
                CALL	send_fin
                RET

.got_can_session
                CALL	respond_to_cancel
                LD	DE, msg_cancelled
                CALL	print_user_msg
                RET

.file_error
                ; recv_file already printed error and sent CAN — just exit
                RET

.err_header
                LD	DE, msg_err_hdr
                CALL	print_user_msg
                CALL	send_can
                RET

.err_file
                LD	DE, msg_err_file
                CALL	print_user_msg
                CALL	send_can
                RET

; ============================================================================
; Main file receive loop (single file, called by recv_session)
; Receives frames with sliding window, buffers in RAM, flushes to disk
; ============================================================================
recv_file
                LD	A, 1
                LD	(expected_seq), A
                LD	HL, RXBUF
                LD	(buf_ptr), HL
                LD	HL, 0
                LD	(buf_used), HL

.recv_loop
                LD	HL, (buf_ptr)
                CALL	recv_frame
                JR	C, .handle_error

                ; save seq before zero-length check clobbers A
                LD	D, A

                ; reset retry counter
                XOR	A
                LD	(retry_count), A

                ; check for EOF (zero-length frame)
                LD	A, B
                OR	C
                JP	Z, .end_of_file

                ; verify sequence number
                LD	A, (expected_seq)
                CP	D
                JR	NZ, .seq_error

                ; advance buffer pointer
                LD	HL, (buf_ptr)
                ADD	HL, BC
                LD	(buf_ptr), HL

                ; track total buffered
                LD	HL, (buf_used)
                ADD	HL, BC
                LD	(buf_used), HL

                ; increment expected sequence
                LD	A, (expected_seq)
                INC	A
                LD	(expected_seq), A

                ; flush before ACK
                LD	HL, (buf_used)
                LD	DE, FLUSH_SIZE
                OR	A
                SBC	HL, DE
                JR	C, .no_flush

                CALL	flush_to_disk
                JR	C, .disk_error
                LD	HL, RXBUF
                LD	(buf_ptr), HL
                LD	HL, 0
                LD	(buf_used), HL

.no_flush
                ; ACK every WIN_SIZE frames
                LD	A, (expected_seq)
                DEC	A
                AND	WIN_SIZE - 1
                JR	NZ, .recv_loop

                LD	A, (expected_seq)
                DEC	A
                CALL	send_ack
                JR	.recv_loop

.handle_error
                ; v0.2.1 §2: recv_frame signals peer-initiated cancel via D=CTRL_CAN.
                ; CAN was already echoed by recv_frame's caller path — just clean up.
                LD	A, D
                CP	CTRL_CAN
                JP	Z, .got_can_recv

                LD	A, (retry_count)
                INC	A
                LD	(retry_count), A
                CP	MAX_RETRIES
                JR	NC, .abort

                LD	A, (expected_seq)
                CALL	send_nak
                JR	.recv_loop

.got_can_recv
                CALL	respond_to_cancel
                LD	DE, msg_cancelled
                CALL	print_user_msg
                SCF                  ; signal error to caller
                RET

.seq_error
                LD	A, (expected_seq)
                CALL	send_nak
                JP	.recv_loop

.abort
                LD	DE, msg_err_abort
                CALL	print_user_msg
                SCF                  ; signal error to caller
                RET

.disk_error
                CALL	send_can
                SCF                  ; signal error to caller
                RET

.end_of_file
                LD	HL, (buf_used)
                LD	A, H
                OR	L
                JR	Z, .eof_ack
                CALL	flush_to_disk
                JR	C, .disk_error

.eof_ack
                LD	A, (expected_seq)
                CALL	send_ack

                LD	DE, msg_done
                CALL	print_user_msg
                OR	A                ; clear carry = success
                RET

; --- recv state ---
expected_seq    DB	0
buf_ptr         DW	RXBUF
buf_used        DW	0
retry_count     DB	0

; ============================================================================
