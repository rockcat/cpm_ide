; Control byte helpers
; ============================================================================

; Send ACK [seq].  A = sequence number.
send_ack
                PUSH	AF
                LD	A, CTRL_ACK
                CALL	uart_tx
                POP	AF
                CALL	uart_tx
                RET

; Send NAK [seq].  A = sequence number.
send_nak
                PUSH	AF
                LD	A, CTRL_NAK
                CALL	uart_tx
                POP	AF
                CALL	uart_tx
                RET

; Send RDY
send_rdy
                LD	A, CTRL_RDY
                CALL	uart_tx
                RET

; Send CAN (cancel) — Z80-initiated. Per v0.2.1 §2:
; sets can_initiated so any incoming CAN is recognised as the peer's
; echo (and not re-echoed); waits briefly for that echo, then drains
; the wire so the next session starts clean.
send_can
                LD	A, 1
                LD	(can_initiated), A
                LD	A, CTRL_CAN
                CALL	uart_tx
                ; wait briefly for peer's echo, then drain
                CALL	uart_rx_timeout
                CALL	uart_flush_rx
                RET

; respond_to_cancel — peer sent CTRL_CAN. Echo back unless we initiated.
; Marks the cancel state so subsequent CAN bytes from either side are no-ops
; (idempotency, v0.2.1 §2.4). Caller should clean up and return to idle.
; Trashes A.
respond_to_cancel
                LD	A, (can_initiated)
                OR	A
                JR	NZ, .skip_echo
                LD	A, CTRL_CAN
                CALL	uart_tx
.skip_echo
                LD	A, 1
                LD	(can_initiated), A
                CALL	uart_flush_rx
                RET

can_initiated   DB	0

; Send FIN
send_fin
                LD	A, CTRL_FIN
                CALL	uart_tx
                RET

; Send wakeup signature ESC ^ S L I D E (v0.2.1 §1).
; Caller: emit at start of recv_session/send_session, before any RDY
; or framed payload. Lets the PC detect SLIDE.COM is alive.
send_wakeup
                LD	HL, wakeup_sig
                LD	B, 7
.loop
                LD	A, (HL)
                CALL	uart_tx
                INC	HL
                DJNZ	.loop
                RET

wakeup_sig      DB	0x1B, 0x5E, 'S', 'L', 'I', 'D', 'E'

; ============================================================================
; recv_control_z80 — wait for PC's ACK/NAK/FIN
; Returns: A = control byte (CTRL_ACK, CTRL_NAK, CTRL_FIN, CTRL_CAN)
;          B = seq (if ACK/NAK)
;          carry set on timeout
; Skips stray RDY and other bytes.
; ============================================================================
recv_control_z80
.wait
                CALL	uart_rx_timeout
                RET	C               ; timeout → carry set

                CP	CTRL_ACK
                JR	Z, .with_seq
                CP	CTRL_NAK
                JR	Z, .with_seq
                CP	CTRL_FIN
                JR	Z, .no_seq
                CP	CTRL_CAN
                JR	Z, .got_can
                ; stray byte (RDY etc) — keep waiting
                JR	.wait

.got_can
                ; v0.2.1 §2: echo CAN back if peer initiated, then return
                ; CTRL_CAN to caller so it can abort cleanly.
                CALL	respond_to_cancel
                LD	A, CTRL_CAN
                OR	A               ; clear carry
                RET

.with_seq
                LD	E, A            ; save control byte (E preserved by uart_rx_timeout)
                CALL	uart_rx_timeout
                JR	C, .timeout_seq
                LD	B, A            ; B = seq
                LD	A, E            ; A = control byte
                OR	A               ; clear carry
                RET

.timeout_seq
                ; got control byte but no seq — treat as timeout
                SCF
                RET

.no_seq
                OR	A               ; clear carry
                RET

; ============================================================================
; Receive frame (used in receive mode)
;
; Expects: SOF SEQ LEN_H LEN_L [PAYLOAD] CRC_H CRC_L
;
; On entry: HL = destination buffer for payload
; Returns:  carry clear = success
;               A = sequence number
;               BC = payload length (0 = end of transfer)
;           carry set = CRC error or timeout
;           D = first byte received (SOF, CTRL_FIN, etc.) if fail_sof
; ============================================================================
recv_frame
                ; clear signal byte; .got_fin / .got_can set it before signalling carry
                LD	D, 0
                ; wait for SOF (or FIN/CAN)
.wait_sof
                CALL	uart_rx_timeout
                JP	C, .fail_sof
                CP	SOF
                JR	Z, .after_sof
                CP	CTRL_FIN
                JR	Z, .got_fin
                CP	CTRL_CAN
                JR	Z, .got_can
                JR	.wait_sof

.got_fin
                ; signal FIN to caller via D=CTRL_FIN, carry set
                LD	D, CTRL_FIN
                SCF
                RET

.got_can
                ; signal CAN to caller via D=CTRL_CAN, carry set (v0.2.1 §2)
                LD	D, CTRL_CAN
                SCF
                RET

.after_sof
                ; --- begin CRC over SEQ+LEN+PAYLOAD ---
                LD	(frame_dst), HL
                LD	HL, 0xFFFF
                LD	(crc_val), HL

                ; receive SEQ
                CALL	uart_rx_timeout
                JP	C, .fail_seq
                LD	(rx_seq), A
                CALL	crc_update_a

                ; receive LEN_H
                CALL	uart_rx_timeout
                JP	C, .fail_lenh
                LD	(rx_len + 1), A
                CALL	crc_update_a

                ; receive LEN_L
                CALL	uart_rx_timeout
                JP	C, .fail_lenl
                LD	(rx_len), A
                CALL	crc_update_a

                ; check for zero-length (end of transfer)
                LD	BC, (rx_len)
                LD	A, B
                OR	C
                JR	Z, .recv_crc

                ; receive payload bytes into (frame_dst), length in BC
                LD	HL, (frame_dst)
                PUSH	HL
                PUSH	BC
.recv_payload
                PUSH	BC
                CALL	uart_rx_timeout
                POP	BC
                JR	C, .payload_err
                LD	(HL), A
                INC	HL
                LD	(frame_dst), HL
                CALL	crc_update_a
                LD	HL, (frame_dst)

                DEC	BC
                LD	A, B
                OR	C
                JR	NZ, .recv_payload
                POP	BC
                POP	HL
                JR	.recv_crc

.payload_err
                POP	BC
                POP	HL
                PUSH    AF
                LD	DE, msg_dbg_tmo
                LD	C, C_WRITESTR
                CALL    BDOS
                POP     AF
                SCF
                RET

                ; receive CRC (high byte first)
.recv_crc
                CALL	uart_rx_timeout
                JR	C, .fail_crch
                LD	(rx_crc + 1), A

                CALL	uart_rx_timeout
                JR	C, .fail_crcl
                LD	(rx_crc), A

                ; compare
                LD	HL, (crc_val)
                LD	DE, (rx_crc)
                OR	A
                SBC	HL, DE
                JR	NZ, .crc_err

                ; success
                LD	A, (rx_seq)
                LD	BC, (rx_len)
                OR	A
                RET

.crc_err
                PUSH	HL
                LD	DE, msg_dbg_crc
                LD	C, C_WRITESTR
                CALL    BDOS
                LD	HL, (crc_val)
                LD	A, H
                CALL    print_hex_a
                LD	A, L
                CALL    print_hex_a
                LD	E, ' '
                LD	C, C_WRITE
                CALL    BDOS
                LD	HL, (rx_crc)
                LD	A, H
                CALL    print_hex_a
                LD	A, L
                CALL    print_hex_a
                LD	E, 13
                LD	C, C_WRITE
                CALL    BDOS
                LD	E, 10
                LD	C, C_WRITE
                CALL    BDOS
                POP     HL
                SCF
                RET

; --- debug fail helpers ---
.dbg_fail_ret
                LD	E, A
                LD	C, C_WRITE
                CALL	BDOS
                SCF
                RET
.fail_sof
                LD	A, 'S'
                JR	.dbg_fail_ret
.fail_seq
                LD	A, '1'
                JR	.dbg_fail_ret
.fail_lenh
                LD	A, '2'
                JR	.dbg_fail_ret
.fail_lenl
                LD	A, '3'
                JR	.dbg_fail_ret
.fail_crch
                LD	A, '4'
                JR	.dbg_fail_ret
.fail_crcl
                LD	A, '5'
                JR	.dbg_fail_ret

; --- frame receive/send temporaries ---
rx_seq          DB	0
rx_len          DW	0
rx_crc          DW	0
crc_val         DW	0
crc_accum       DW	0
frame_dst       DW	0

; ============================================================================
; Receive header frame
; Header payload: null-terminated filename, then 4 bytes file size (LE)
; Returns: carry clear = success, carry set = error
;          D = first byte if FIN was received instead of header
; ============================================================================
recv_header
                LD	HL, RXBUF
                CALL	recv_frame
                JR	C, .hdr_fail

                LD	DE, msg_dbg_ok
                LD	C, C_WRITESTR
                CALL	BDOS

                CALL	parse_filename
                RET

.hdr_fail
                LD	DE, msg_dbg_fail
                LD	C, C_WRITESTR
                CALL	BDOS
                SCF
                RET

; ============================================================================
