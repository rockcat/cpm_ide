; send_window_from_buf — send frames from RXBUF covering tx_chunk_len bytes
; Updates tx_seq.  Sends up to WIN_SIZE frames at a time, waits for ACK
; between windows if chunk is larger than one window.
; ============================================================================
send_window_from_buf
                LD	A, (tx_seq)
                LD	(tx_win_start), A

                LD	HL, RXBUF
                LD	DE, (tx_chunk_len)

.frame_loop
                ; bail out if uart_tx failed (PC disconnected)
                LD	A, (tx_fail)
                OR	A
                RET	NZ

                ; any data left?
                LD	A, D
                OR	E
                RET	Z

                ; determine this frame's payload size: min(FRAME_SIZE, remaining)
                PUSH	HL
                PUSH	DE
                LD	BC, FRAME_SIZE
                ; if DE < FRAME_SIZE, use DE
                EX	DE, HL          ; HL = remaining
                OR	A
                SBC	HL, BC          ; HL = remaining - FRAME_SIZE
                JR	NC, .use_frame_size
                ; remaining < FRAME_SIZE
                ADD	HL, BC          ; restore HL = remaining
                LD	B, H
                LD	C, L            ; BC = remaining
                JR	.size_ok
.use_frame_size
                ; BC = FRAME_SIZE already
.size_ok
                EX	DE, HL          ; restore DE = (remaining - sent) or updated
                POP	DE              ; DE = original remaining
                POP	HL              ; HL = buffer pointer

                ; BC = frame payload size
                ; save remaining count
                PUSH	DE
                PUSH	HL
                PUSH	BC

                ; send this frame
                LD	A, (tx_seq)
                CALL	send_frame

                POP	BC              ; frame size
                POP	HL
                POP	DE

                ; advance buffer pointer
                ADD	HL, BC

                ; subtract from remaining
                EX	DE, HL
                OR	A
                SBC	HL, BC
                EX	DE, HL

                ; increment seq
                LD	A, (tx_seq)
                INC	A
                LD	(tx_seq), A

                JR	.frame_loop

; ============================================================================
; send_frame — send one frame on the wire
; A = seq, HL = payload pointer, BC = payload length
; Frame: SOF SEQ LEN_H LEN_L PAYLOAD CRC_H CRC_L
; ============================================================================
send_frame
                LD	(tx_frame_seq), A
                LD	(tx_frame_ptr), HL
                LD	(tx_frame_len), BC

                ; clear tx failure flag
                XOR	A
                LD	(tx_fail), A

                ; init CRC
                LD	HL, 0xFFFF
                LD	(crc_val), HL

                ; send SOF
                LD	A, SOF
                CALL	uart_tx

                ; send SEQ + update CRC
                LD	A, (tx_frame_seq)
                CALL	uart_tx
                LD	A, (tx_frame_seq)
                CALL	crc_update_a

                ; send LEN_H + update CRC
                LD	A, (tx_frame_len + 1)
                CALL	uart_tx
                LD	A, (tx_frame_len + 1)
                CALL	crc_update_a

                ; send LEN_L + update CRC
                LD	A, (tx_frame_len)
                CALL	uart_tx
                LD	A, (tx_frame_len)
                CALL	crc_update_a

                ; send payload + update CRC
                LD	BC, (tx_frame_len)
                LD	A, B
                OR	C
                JR	Z, .sf_crc      ; zero-length — skip payload

                LD	HL, (tx_frame_ptr)
.sf_payload
                LD	A, (HL)
                CALL	uart_tx
                ; bail out if uart_tx timed out (PC disconnected)
                LD	A, (tx_fail)
                OR	A
                JR	NZ, .sf_crc     ; skip rest, CRC will be wrong but don't care
                LD	A, (HL)         ; reload (uart_tx preserves AF but crc trashes A)
                PUSH	HL
                PUSH	BC
                CALL	crc_update_a
                POP	BC
                POP	HL
                INC	HL
                DEC	BC
                LD	A, B
                OR	C
                JR	NZ, .sf_payload

.sf_crc
                ; send CRC high then low
                LD	A, (crc_val + 1)
                CALL	uart_tx
                LD	A, (crc_val)
                CALL	uart_tx
                RET

tx_frame_seq    DB	0
tx_frame_ptr    DW	0
tx_frame_len    DW	0

; ============================================================================
; read_from_disk — read up to FLUSH_SIZE bytes from open file into RXBUF
; Returns: BC = bytes read
;          carry set if EOF was reached (last read returned non-zero)
; ============================================================================
read_from_disk
                LD	HL, RXBUF
                LD	DE, 0           ; DE = total bytes read
                LD	A, FLUSH_SIZE / 128
                LD	(rd_records), A ; records to read

.rd_loop
                ; set DMA
                PUSH	DE
                PUSH	HL
                LD	D, H
                LD	E, L
                LD	C, F_SETDMA
                CALL	BDOS

                ; read one 128-byte record
                LD	DE, FCB
                LD	C, F_READ
                CALL	BDOS
                POP	HL              ; restore buf ptr
                POP	DE              ; restore total

                OR	A
                JR	NZ, .rd_eof     ; BDOS returns non-zero at EOF

                ; advance
                LD	BC, 128
                ADD	HL, BC
                EX	DE, HL
                ADD	HL, BC
                EX	DE, HL

                LD	A, (rd_records)
                DEC	A
                LD	(rd_records), A
                JR	NZ, .rd_loop

                ; full chunk read, no EOF
                LD	B, D
                LD	C, E            ; BC = total bytes read
                OR	A               ; clear carry
                RET

.rd_eof
                ; EOF reached, return what we have
                LD	B, D
                LD	C, E
                SCF
                RET

rd_records      DB	0

; ============================================================================
