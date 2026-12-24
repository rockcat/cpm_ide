; UART initialisation
; Set up 16C650: 19200 baud, 8N1, FIFOs enabled, RTS/CTS flow control
; ============================================================================
uart_init
                ; enable DLAB to set baud rate
                LD	A, 0x83           ; DLAB=1, 8 data bits, 1 stop, no parity
                OUT	(UART_LCR), A

                ; divisor for 19200 (1.8432MHz crystal: divisor = 6)
                LD	A, 6
                OUT	(UART_BASE + 0), A
                XOR	A
                OUT	(UART_BASE + 1), A

                ; clear DLAB, keep 8N1
                LD	A, 0x03
                OUT	(UART_LCR), A

                ; enable FIFOs, 8 byte trigger level, clear both
                LD	A, 0x87
                OUT	(UART_FCR), A

                ; enable RTS, enable auto flow control
                LD	A, MCR_RTS | MCR_AFE
                OUT	(UART_MCR), A

                ; disable interrupts (we poll)
                XOR	A
                OUT	(UART_IER), A

                RET

; ============================================================================
; UART primitives
; ============================================================================

; Receive a single byte (blocking)
uart_rx
                IN	A, (UART_LSR)
                BIT	0, A
                JR	Z, uart_rx
                IN	A, (UART_RBR)
                RET

; Receive byte with timeout (~2s at 8MHz)
; Returns: A = byte, carry clear on success; carry set on timeout
; Trashes: B (outer), D (inner)
uart_rx_timeout
                LD	B, 0
.outer
                LD	D, 0
.inner
                IN	A, (UART_LSR)
                BIT	0, A
                JR	NZ, .got_byte
                DEC	D
                JR	NZ, .inner
                DEC	B
                JR	NZ, .outer
                SCF
                RET
.got_byte
                IN	A, (UART_RBR)
                OR	A                 ; clear carry
                RET

; Send a single byte via UART (with ~330ms timeout for CTS)
; A = byte to send.  Preserves all registers.
; On timeout: sets (tx_fail) flag (checked by send_frame)
uart_tx
                PUSH	AF
                PUSH	BC
                LD	B, 0
                LD	C, 0
.wait
                IN	A, (UART_LSR)
                BIT	5, A
                JR	NZ, .ready
                DEC	C
                JR	NZ, .wait
                DEC	B
                JR	NZ, .wait
                ; timeout — set failure flag
                LD	A, 1
                LD	(tx_fail), A
                POP	BC
                POP	AF
                RET
.ready
                POP	BC
                POP	AF
                OUT	(UART_THR), A
                RET

tx_fail         DB	0

; Flush UART receive FIFO
uart_flush_rx
.flush_loop
                IN	A, (UART_LSR)
                BIT	0, A
                RET	Z
                IN	A, (UART_RBR)
                JR	.flush_loop

; ============================================================================
