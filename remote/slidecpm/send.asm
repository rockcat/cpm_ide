; SEND SESSION (multi-file from command line)
; Handshake: Z80 (sender) sends RDY, waits for PC's RDY echo.
; Then: for each file: open → send_file_tx → close. After all files: FIN exchange.
; ============================================================================
send_session
                ; reset cancel state and emit wakeup signature (v0.2.1 §1)
                XOR	A
                LD	(can_initiated), A
                CALL	send_wakeup

                ; --- Handshake: sender sends RDY, waits for PC's RDY echo ---
                LD	E, 150           ; ~30s
.wait_pc
                CALL	send_rdy
                CALL	uart_rx_timeout
                JR	C, .wait_retry
                CP	CTRL_RDY
                JR	Z, .pc_ready
                CP	CTRL_CAN
                JR	Z, .got_can_hs
                ; not RDY — keep trying
                JR	.wait_pc

.wait_retry
                DEC	E
                JR	NZ, .wait_pc
                ; gave up
                LD	DE, msg_err_nopc
                CALL	print_user_msg
                RET

.got_can_hs
                CALL	respond_to_cancel
                LD	DE, msg_cancelled
                CALL	print_user_msg
                RET

.pc_ready
                CALL	uart_flush_rx

                ; --- File loop: send each file from command line ---
.next_file
                CALL	next_send_fname
                JR	Z, .all_sent    ; no more filenames

                ; --- Set up FCB from send_fname ---
                ; Copy send_fname into RXBUF so parse_filename can use it
                LD	HL, send_fname
                LD	DE, RXBUF
                LD	BC, 13
                LDIR

                CALL	parse_filename

                ; print filename - cant do this if we are using CON for IO
                ; LD	DE, msg_sending
                ; CALL	print_user_msg
                ; CALL	print_fcb_name

                ; open file
                LD	DE, FCB
                LD	C, F_OPEN
                CALL	BDOS
                CP	0xFF
                JR	Z, .err_open

                ; compute file size via BDOS F_FSIZE
                CALL	compute_file_size

                ; send file
                CALL	send_file_tx

                ; close file
                CALL	close_file

                ; v0.2.1 §2: if cancel happened during this file, abort the
                ; whole session — don't try to send subsequent files into a
                ; peer that has returned to idle.
                LD	A, (can_initiated)
                OR	A
                JR	NZ, .session_cancelled

                JR	.next_file      ; loop for next file

.session_cancelled
                LD	DE, msg_cancelled
                CALL	print_user_msg
                RET

.all_sent
                ; Print BEFORE the FIN exchange — see the comment in
                ; recv_session .got_fin. Once PC sees our FIN, it sends an
                ; echo and closes the port, so keep status text before it.
                ; LD	DE, msg_done_session
                ; CALL	print_user_msg

                ; --- Send FIN, wait for echo ---
                CALL	send_fin
                ; wait for FIN echo (brief timeout)
                CALL	recv_control_z80
                ; don't care about result — we're done
                RET

.err_open
                LD	DE, msg_err_open
                CALL	print_user_msg
                ; continue with remaining files
                JR	.next_file

; ============================================================================
; Compute file size using BDOS function 35
; Sets file_size (4 bytes) = random record count × 128
; FCB must be set up with filename already opened.
; ============================================================================
compute_file_size
                ; zero random record field (FCB+33..35)
                XOR	A
                LD	(FCB + 33), A
                LD	(FCB + 34), A
                LD	(FCB + 35), A

                ; BDOS F_FSIZE sets FCB+33..35 to record count
                LD	DE, FCB
                LD	C, F_FSIZE
                CALL	BDOS

                ; file_size = record_count << 7  (record_count * 128)
                ; record_count is 3 bytes: R0=FCB+33, R1=FCB+34, R2=FCB+35
                ; After <<7:
                ;   byte 0 = (R0 & 1) << 7
                ;   byte 1 = (R0 >> 1) | ((R1 & 1) << 7)
                ;   byte 2 = (R1 >> 1) | ((R2 & 1) << 7)
                ;   byte 3 = R2 >> 1


                ; bytes 0-1 via HL shift
                LD      HL, (FCB + 33)   ; HL = R1:R0
                LD      E,  (FCB + 35)   ; E  = R2
                LD      D, 0
                LD      B, 7             ; shift 7 bits   
.shift
                SLA     L
                RL      H
                RL      E
                RL      D
                DJNZ    .shift

                LD	(file_size), HL
                LD  (file_size + 2), DE

                RET

; ============================================================================
; send_file_tx — send one file over the wire
; FCB must be open, file_size must be set.
; Uses RXBUF as read buffer (same 4KB region).
; ============================================================================
send_file_tx
                ; --- Send header frame ---
                ; build header payload in RXBUF: "FILENAME.EXT\0" + 4-byte LE size
                CALL	build_header_payload
                ; BC = payload length (returned by build_header_payload)
                ; send as frame with seq 0
                LD	HL, RXBUF
                XOR	A               ; seq = 0
                CALL	send_frame

                ; wait for ACK — retry on timeout (v0.2.1: a real ACK reply
                ; can be a lot slower than the ~2s-at-8MHz uart_rx_timeout
                ; window on a fast Z80, so give the PC MAX_RETRIES chances
                ; before giving up, same budget as the data-frame window).
                XOR	A
                LD	(hdr_retry), A
.hdr_wait_ack
                CALL	recv_control_z80
                JR	C, .hdr_timeout
                CP	CTRL_ACK
                JP	NZ, .tx_abort
                JR	.hdr_ack_ok

.hdr_timeout
                LD	A, (hdr_retry)
                INC	A
                LD	(hdr_retry), A
                CP	MAX_RETRIES
                JP	NC, .tx_abort
                JR	.hdr_wait_ack

.hdr_ack_ok
                ; --- Main send loop ---
                LD	A, 1
                LD	(tx_seq), A
                XOR	A
                LD	(tx_retry), A
                LD	(tx_eof), A

.read_loop
                ; read up to FLUSH_SIZE bytes from disk into RXBUF
                CALL	read_from_disk
                ; BC = bytes read, carry set if EOF reached
                LD	(tx_chunk_len), BC

                ; save EOF flag in variable (no stack juggling)
                LD	A, 0
                JR	NC, .no_eof_yet
                LD	A, 1
.no_eof_yet
                LD	(tx_eof), A

                ; nothing read? just send EOF frame
                LD	A, B
                OR	C
                JR	Z, .send_eof

                ; --- Send window of frames from RXBUF ---
.send_window
                CALL	send_window_from_buf

                ; if EOF, append zero-length frame after data
                LD	A, (tx_eof)
                OR	A
                JR	Z, .wait_ack

                LD	HL, RXBUF
                LD	A, (tx_seq)
                LD	BC, 0
                CALL	send_frame

.wait_ack
                ; wait for ACK/NAK
                CALL	recv_control_z80
                JR	C, .tx_timeout
                CP	CTRL_NAK
                JR	Z, .handle_nak
                CP	CTRL_ACK
                JR	NZ, .tx_abort

                ; ACK received — reset retries
                XOR	A
                LD	(tx_retry), A

                ; done if EOF was set
                LD	A, (tx_eof)
                OR	A
                JR	NZ, .tx_done
                JR	.read_loop

.send_eof
                ; nothing read — just send EOF frame
                LD	HL, RXBUF
                LD	A, (tx_seq)
                LD	BC, 0
                CALL	send_frame
                LD	A, 1
                LD	(tx_eof), A
                JR	.wait_ack

.handle_nak
                LD	A, (tx_retry)
                INC	A
                LD	(tx_retry), A
                CP	MAX_RETRIES
                JR	NC, .tx_abort
                ; rewind tx_seq to start of this window and retransmit
                LD	A, (tx_win_start)
                LD	(tx_seq), A
                JR	.send_window

.tx_timeout
                ; reserved failure flag; BIOS-backed transmit currently clears it
                LD	A, (tx_fail)
                OR	A
                JR	NZ, .tx_abort
                LD	A, (tx_retry)
                INC	A
                LD	(tx_retry), A
                CP	MAX_RETRIES
                JR	NC, .tx_abort
                LD	A, (tx_win_start)
                LD	(tx_seq), A
                JR	.send_window

.tx_abort
                LD	DE, msg_err_abort
                CALL	print_user_msg
                RET

.tx_done
                ; LD	DE, msg_done
                ; CALL	print_user_msg
                RET

tx_seq          DB	0
tx_retry        DB	0
tx_eof          DB	0
tx_chunk_len    DW	0
tx_win_start    DB	0
hdr_retry       DB	0

; ============================================================================
