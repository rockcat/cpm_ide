;******************************************************
;RAM Variables and Storage, all initialized during load
;******************************************************
;------------------------------
;Xmodem file transfer variables
;------------------------------
RXBDIF:	db	0	;Received block number minus
			;..previous block's block number
XBLOCK:	dw	0	;16-bit Current block number 
ERRCNT:	db	0	;Error count
RX1ST:	db	0	;0 means 1st chr ever received
TIMRLD:	dw	0001h	;receive timeout value
			;initialized for receiver flush in INIT
TIMRH:	db	0	;high byte of timer

;------------------------
;Disk buffering variables
;------------------------
BLKPTR:	dw	BUFFER	;Points to next block in BUFFER
BUFCNT:	dw	0	;Count of 128-byte blocks in BUFFER
BUFMAX:	db	0	;Max address in BUFFER/256

EOFLAG:	db	0	;EOF flag (0 means no EOF yet)

;---------------------------
;Other initialized variables
;---------------------------
XMODE:	db	0FFh	;00: send
			;X1: Rx, not currently flushing
			;X2: Rx, currently flushing
			;01 or 02: no disk writes yet
			;8x: disk writes have occured 
			;FFh: uninitialized

CRCFLG:	db	SELCRC	;0 for checksum, NZ for CRC
			;init to SELCRC for receiving

PACCNT:	db	0	;Count-down for pacifiers. Init to
			;start new line
			;FFh disables pacifiers.

;*****************************************************
;Buffer for Xmodem blocks. This buffer overwrites the
;following initialization code, as well as CP/M's CCP.
;*****************************************************
;Force the BUFFER to be page-aligned for faster compares

BPAGER	equ	$
BUFFER:	equ	(BPAGER+255) and 0FF00h

;===========================================================
;= The following subroutines and variables are used only   =
;= during the initial command line processing, and get     =
;= wiped out by the BUFFER, once we start transfering data.=
;===========================================================
;-----------------------------------------------------
;Defaulted variables needed only during initialization
;-----------------------------------------------------
OPMODE:	db	0	;0 means reading from command line
			;01h means reading from XMODEM.CFG
			;80h means end of file forXMODEM.CFG
			;..0 means command line
BYTCNT:	db	0	;command buffer bytes
CPUMHZ:	db	2	;CPU speed in MHz (for timeouts)
XPORT:	db	1	;Transfer port defaults to RDR/PUN
ENHRDR:	db	0	;01 for RDR that returns with
			;..Z set if chr not ready
FORCE:	db	0	;01 means /F: overwrite an existing
			;..file on /R without asking
