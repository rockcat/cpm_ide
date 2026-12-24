; ============================================================================
; SLIDE v0.5.1 - Serial Line Inter-Device (file) Exchange
; Custom file transfer protocol for Z80 / CP/M (wire protocol v0.2.1)
; Target: 8MHz Z80, TL16C550 UART with 16-byte FIFO, auto RTS/CTS flow control
;
; Usage:  SLIDE              — receive mode (default)
;         SLIDE R            — receive mode (explicit)
;         SLIDE S FILE.COM   — send FILE.COM to PC
;         SLIDE S A.COM B.DAT — send multiple files
;
; v0.2.1 amendments (vs v0.2):
;   §1 Wakeup signature: emit ESC ^ S L I D E on entering SLIDE mode,
;      before any RDY/control/payload. Lets the host (e.g. Beastty)
;      detect that SLIDE.COM is alive without polling.
;   §2 Bidirectional CTRL_CAN: either side may initiate cancel; the
;      other side echoes CTRL_CAN back within ~500 ms. Idempotent —
;      a second CAN from the same side is a no-op.
; ============================================================================
;
                OUTPUT	slide.com

; --- UART hardware (16C550)
UART_BASE       EQU	0x20             ; base I/O address
UART_RBR        EQU	UART_BASE + 0    ; receive buffer (read)
UART_THR        EQU	UART_BASE + 0    ; transmit holding (write)
UART_IER        EQU	UART_BASE + 1    ; interrupt enable
UART_FCR        EQU	UART_BASE + 2    ; FIFO control (write)
UART_LCR        EQU	UART_BASE + 3    ; line control
UART_MCR        EQU	UART_BASE + 4    ; modem control
UART_LSR        EQU	UART_BASE + 5    ; line status
UART_MSR        EQU	UART_BASE + 6    ; modem status
UART_SCR        EQU	UART_BASE + 7    ; scratch register

; MCR bit masks
MCR_RTS         EQU	0x02             ; request to send
MCR_AFE         EQU	0x20             ; auto flow control enable

; LSR bit masks
LSR_DR          EQU	0x01             ; data ready
LSR_THRE        EQU	0x20             ; transmit holding register empty

; --- Protocol constants -----------------------------------------------------
MAX_RETRIES     EQU	15               ; ~10s before giving up (15 * 660ms per cycle)
SOF             EQU	0x01             ; start of frame
CTRL_ACK        EQU	0x06             ; acknowledge
CTRL_NAK        EQU	0x15             ; negative acknowledge
CTRL_RDY        EQU	0x11             ; ready / handshake
CTRL_FIN        EQU	0x04             ; end of session (renamed from CTRL_EOT)
CTRL_CAN        EQU	0x18             ; cancel (disk error)

WIN_SIZE        EQU	4                ; sliding window size
FRAME_SIZE      EQU	1024             ; payload bytes per frame
FLUSH_SIZE      EQU	WIN_SIZE * FRAME_SIZE ; 4KB - flush to disk threshold

; --- CP/M BDOS --------------------------------------------------------------
IOBYTE          EQU	0x0003
BDOS            EQU	0x0005
FCB             EQU	0x005C
DMA_ADDR        EQU	0x0080
CMDTAIL         EQU	0x0080           ; command tail length byte
CMDTEXT         EQU	0x0081           ; command tail text
F_OPEN          EQU	15
F_CLOSE         EQU	16
F_DELETE        EQU	19
F_READ          EQU	20
F_WRITE         EQU	21
F_CREATE        EQU	22
F_SETDMA        EQU	26
F_FSIZE         EQU	35               ; compute file size (sets random record field)
C_WRITESTR      EQU	9
C_WRITE         EQU	2

; --- Memory layout -----------------------------------------------------------
RXBUF           EQU	0x8000           ; 4KB buffer (used for both send and receive)
RXBUF_END       EQU	RXBUF + FLUSH_SIZE
CRC_TABLE       EQU	0x9000           ; 512 bytes for CRC-16-CCITT lookup table

; ============================================================================
; Entry point
; ============================================================================
                ORG	0x0100           ; CP/M TPA

entry
                ; save/set IOBYTE to keep BIOS off the UART
                LD	HL, IOBYTE
                LD	A, (HL)
                LD	DE, iobyte_saved
                LD	(DE), A

                LD	A, 0b01010110   ; CON=BAT, RDR=PTR, LST=CRT
                LD	(HL), A

                CALL	init_crc_table
                CALL	uart_init

                ; parse command line to determine mode
                CALL	parse_cmdline

                ; branch on mode
                LD	A, (mode)
                OR	A
                JR	NZ, .do_send

                ; --- receive mode ---
                LD	DE, msg_banner_recv
                CALL	print_user_msg
                CALL	recv_session
                JR	.out

.do_send
                ; --- send mode ---
                LD	DE, msg_banner_send
                CALL	print_user_msg
                CALL	send_session
                JR	.out

.out            ; restore original IOBYTE
                LD	HL, iobyte_saved
                LD	DE, IOBYTE
                LD	A, (HL)
                LD	(DE), A

                RST	0               ; warm start back to CP/M

iobyte_saved    DB      0

; ============================================================================
                INCLUDE	"slide-common/cmdline.asm"
                INCLUDE	"slide/serial.asm"
                INCLUDE	"slide-common/frames.asm"
                INCLUDE	"slide-common/fcb.asm"
                INCLUDE	"slide/receive.asm"
                INCLUDE	"slide-common/flush.asm"
                INCLUDE	"slide/send.asm"
                INCLUDE	"slide/send-frame.asm"
                INCLUDE	"slide-common/names.asm"
                INCLUDE	"slide/util.asm"
                INCLUDE	"slide-common/messages.asm"