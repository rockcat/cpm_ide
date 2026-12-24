
;***INIT-Only Routine************************
;Initialization: parse XMODEM.CFG and command
;line, set up for transmit or receive
;********************************************
INIT:	lxi	SP,LSTACK	;use local stack

;------------------------------------------------------
;Set default CPU speed to 4MHZ and fix the help message
;if a Z80 is detected. Othwerwise, leave it at 2MHz.
;(The user can later change this with /Z option)
;------------------------------------------------------
	sub	a		;test for 8080 or Z80
	jpe	IS8080
	mvi	a,4		;Assume Z80s run 4 MHz
	sta	CPUMHZ
	adi	'0'		;fix default in help
	sta	DMHZ		;..message too
IS8080:
;----------------------------------------------------
;Initialize CP/M's default File Control Block for
;disk transfers: Check for an option crammed against
;the filename in the FCB, and clean it up (by padding
;it with spaces) if necessary. Fill the FCB Extent
;bytes with zeros, as required. Test for options,
;but no filename provided.
;----------------------------------------------------
	lxi	d,FCBNL*256+FCBCLR ;2 counters

	lxi	h,FCBFN		;file name in FCB
	mvi	a,'/'		;option marker

	cmp	m		;options without filename?
	jz	NOFNER		;Y: error exit

FFCB1:	cmp	m
	jnz	FFCB2

	mvi	a,' '
	mov	m,a

	inx	h		;force all future tests
	mov	m,a		;..at FFCB1 to pass
	dcx	h

FFCB2:	inx	h
	dcr	d
	jnz	FFCB1

;Clear the FCB Extent bytes to 0's as required by CP/M
; d=0
; e=FCBCLR
; hl=FCBEXT

FFCB3:	mov	m,d
	inx	h
	dcr	e
	jnz	FFCB3
;----------------------------------------------------
;Skip over the filename in the command line tail to
;find the beginning of command line options. If there
;is no filename, then just print the help screens.
;(The filename can only come from the command line)
;  OPMODE=0
;----------------------------------------------------
	lxi	d,COMBUF	;CP/M cmd line tail
	ldax	d		;1st byte is the byte count
	sta	BYTCNT

	cpi	100		;max input line length
	jnc	BADINP		;..else it clobbers the stack

	inx	d		;point to 1st chr

	call	WSKIP		;skip initial whitespace
	jc	HLPEXT		;Just XMODEM: help

;Scan past the file name, which
;either ends with a space or a '/'

SKPFIL:	call	CMDCEI		;get input, find end of item
	jnz	SKPFIL
;-------------------------------------------------------
;look for a configuration file and parse it for options,
;if it exists. Set the DMA address first, since since
;CP/M 1.4 will clobber the DMA address in BOPEN.
;  de=address of 1st option on the command line
;  hl=BYTCNT
;-------------------------------------------------------
	xra	a
	mov	b,m
	mov	m,a		;BYTCNT=0

	push	h		;BYTCNT
	push	d		;command line pointer
	push	b		;BYTCNT value

	inr	a		;a=1
	sta	OPMODE		;read XMODEM.CFG

	lxi	d,CFGBUF
	mvi	c,BSTDMA	;Set CP/M DMA address
	call	GOBDOS

	lxi	d,CFGFCB	;FCB describes file to open
	mvi	c,BOPEN		;CP/M FILE OPEN function
	call	GOBDOS		;M set if a's msb is set
				;-1 means open failure
				;..meaning no XMODEM.CFG
	cp	PARSE		;CMDCHR will initialize de

	pop	b		;BYTCNT value
	pop	d		;command line pointer
	pop	h		;BYTCNT
	mov	m,b		;restore BYTCNT
;--------------------------
;Parse command line options
;--------------------------
	xra	a		;parse command line next
	sta	OPMODE

	call	PARSE		;finally, find options
;-----------------------------------------------------
;Run any user-defined initialization code
;(Up to 12 bytes get filled in here by the /I0 option)
;-----------------------------------------------------
CINIT:	nop
	nop
	nop
	nop
	nop
	nop
	nop
	nop
	nop
	nop
	nop
	nop
;--------------------------------------------------------
;Patch RXBYTE and TXBYTE for the transfer port specified
;by the /X option, or by the default transfer port.
;Also set TIMRLD to the correct value for 1/2 second
;receive timouts, based on XPORT and CPU speed. Flush the
;receiver unless it's RDR that's not modified to return
;with Z set when no chr is waiting.
;On Entry
;  XPORT    ENHRDR     Port
;   0         x      Console
;   1         0      PUN/Standard RDR
;   1         1      PUN/Enhanced RDR
;   2         x      Direct I/O
;   3         x      Custom I/O
;-------------------------------------------------------
	lxi	h,PORTAB
	lda	XPORT

	add	a		;*2
	mov	e,a
	add	a		;*4
	add	e		;*6
	mov	e,a
	mvi	d,0
	dad	d

	mov	c,m
	inx	h
	mov	b,m		;bc=timeout value

	inx	h
	mov	e,m
	inx	h
	mov	d,m		;de=RX byte routine addr
	xchg

;Check for enhanced RDR if RDR is selected, and
;flush the reader unless it's the unmodified RDR port
;(which would hang forever waiting for input)

	cpi	6		;RDR port?
	jnz	PP1		;n: hl has correct address

	lda	ENHRDR		;Enhanced RDR?
	ora	a
	jz	PP1		;n: hl has correct address

	lxi	h,RXERDR	;y: update patch

PP1:	shld	RXROUT+1
	cnz	RXBYT1		;flush receiver unless it's
				;..unmodified RDR
PPTIMO:				;(timeout goes to PPTIMO)

	xchg
	inx	h
	mov	e,m
	inx	h
	mov	d,m		;de=TX byte routine addr
	xchg
	shld	TXROUT+1

;Set TIMRLD based on CPU speed and port cycles in bc
;
;  bc = CPU cycles for 0.5 sec loop assuming 1 MHz CPU
;  CPUMHZ = CPU speed, in MHz
	lda	CPUMHZ
	lxi	h,0

ADJMHZ:	dad	b
	dcr	a
	jnz	ADJMHZ

	shld	TIMRLD		;timer reload value

;--------------------------------------
;If neither /R nor /S then ask the user
;--------------------------------------
	lda	XMODE		;did /R or /S get set?
	ora	a		;-1 meant uninitialized
	jp	GOTDIR		;with XMODEnin a

ASKRS:	call	CILPRT
	db	'Send or receive (S/R)?',' '+80h

	call	GETANS

	sui	'R'		;'R' and 'S' are adjacent
	sui	2		;'R' or 'S'?
	jnc	ASKRS		;n: try again

	cma			;0 for send, 1 for receive
	sta	XMODE
GOTDIR:
;----------------------------------------------
;Branch to do transmit- or receive-specific
;initialization, based on XMODE, which is in a
;----------------------------------------------
	call	CILPRT		;Begin message
	db	'File',' '+80h

	lda	XMODE
	ora	a		;Z means receive
	jnz	GORX
;==========================================
;Set up for TXFILE 
; FCB has the file name
; 'File ' has already been printed
; CP/M's DMA address is still CFGBUF
; FCB is set up with the transfer file name
;==========================================
	lxi	h,WAITNK	;timeout return address
	shld	RTORET		;..for RXBYTE

	mvi	c,BOPEN		;CP/M FILE OPEN function
	call	FCBDOS		;set de=FCB, -1 means fail
	jm	FOFAIL

;Continue announcing

	call	ILPRNT
	db	'open',CR
	db	'Sen','d'+80h

	call	ANNCTP		;announce transfer port
;--------------------------------------------------
;Setup is done - go transmit the file
; FCB is valid
; File is open
; File-open message has been printed on the console
;--------------------------------------------------
	jmp	TXFILE
;====================================
;Set up for RXFILE
; FCB has the file name
; 'File ' has already been printed
; CP/M's DMA address is set to CFGBUF
;====================================
GORX:
;--------------------------------------------
;If the file already exists then ask to
;overwrite it. (BSERCH will write a directory
;block at the current DMA address = CFGBUF)
;--------------------------------------------
	mvi	c,BSERCH	;Search directory for file
	call	FCBDOS		;sets de=FCB
	jm	FILNEX		;-1 means not there (ok)

	lda	FORCE		;/F given? skip the prompt
	ora	a
	jnz	RXFORCE		;Y: overwrite without asking

	call	ILPRNT		;continue message
	db	'exists. Overwrite (Y/N)','?'+80h

	call	GETANS		;Get 1-chr response
	cpi	'Y'
	jnz	EXIT

RXFORCE:
	call	FERASE		;erase existing file
				;returns de=FCB
	call	CILPRT
	db	'File',' '+80h
FILNEX:
;-------------------------------------------------
;Create file on disk (for writing) and report.
;  FCB has file name
;  'File ' has already been printed on the console
;-------------------------------------------------
	call	ILPRNT		;either 'File created'
				;or 'File create error'
	db	'creat','e'+80h

	mvi	c,BMAKE		;CP/M CREATE FILE func
	call	FCBDOS		;sets de=FCB
	jm	FCERR		;-1 means create error
;--------------------------------------
;Tell user that we are ready
;'File create' has already been printed
;--------------------------------------
	call	ILPRNT		;finish message

	db	'd'		;end of 'File created'
	db	CR,'Recei','v'+80h

	call	ANNCTP		;announce port setup
;---------------------------------------------
;Eat up to 256 characters until the line is
;idle for 1 second. Error exit (in PURGE) if
;no timeout before 256 characters are received.
;----------------------------------------------
	lxi	h,RPRGDN	;Timeout return address
	shld	RTORET		;..for RXBYT1 and RXBYTE

	call	PURGE		;go eat chrs
RPRGDN:				;timeout "returns" here
;-------------------------------------------
;Install timeout return address for transfer
;-------------------------------------------
	lxi	h,RXSERR	;Timeout return address
	shld	RTORET		;..for RXBYT1 and RXBYTE
;--------------------------------------------
;Set initial character to NAK or SELCRC, and
;report error checking mode (checksum or CRC)
;--------------------------------------------
	lda	CRCFLG		;CRC or checksum?
	ora	a		;0 means checksum
				;NZ means CRC

				;a=SELCRC here
	cnz	PCRC		;saves a at NAKCHR
				;..prints ' with CRCs'
				;..returns with Z cleared
	cz	PCKSUM		;print ' with checksums'
;-----------------------------------------------
;If the console port is the transfer port then
;stall for a few seconds to give the user time
;to start the Xmodem send on the other end.
;-----------------------------------------------
	lda	XPORT		;console?
	ora	a		;clears carry
	jnz	RXIND

	lda	CPUMHZ		;adjust for CPU speed
	mov	b,a

RIDEL:	lxi	h,8929*CRSTAL	;delay loop time

RIDEL1:	call	CCTRLC		;(about 200 cycles)
	dcx	h		;(5)timeout timer?
	mov	a,l		;(5)Test for 16-bit 0
	ora	h		;(4)clears carry
	jnz	RIDEL1		;(10)

;224 cycles/pass
;1 second = 1,000,000 uS = 2,000,000 cycles
;2,000,000/224 = 8929

	dcr	b
	jnz	RIDEL
RXIND:
;-----------------------------------------
;Prepare to send the initial NAK or SELCRC
;to initiate transfer, and go receive.
;  Carry is clear
;-----------------------------------------
	lda	NAKCHR		;Initial ACK
	jmp	RXFILE

;***INIT-Only Subroutine**************
;Announce transfer port. Disable
;pacifiers if transfer port is CON
;On Entry:
;  XPORT is valid
;  'send' or 'receiv' has been printed
;Trashes psw,c
;*************************************
ANNCTP:	call	ILPRNT
	db	'ing via',' '+80h

	lda	XPORT
	dcr	a
	jm	TVC

	dcr	a
	jm	TVR
	jz	TVD

	call	ILPRNT
	db	'custom cod','e'+80h
	ret

TVD:	call	ILPRNT
	db	'direct I/','O'+80h
	ret

TVR:	call	ILPRNT
	db	'RDR/PU','N'+80h
	ret

;CON: turn off pacifiers

TVC:	sta	PACCNT		;a=FFh
	call	ILPRNT
	db	'CO','N'+80h
	ret

;***INIT-Only Subroutine**************************
;Get a 1-character response (with editing, CR, and
;potential control-C) from the user
;On Exit:
;  a=uppercase response, if 1 chr typed
;  a=ff for no characters typed
;  a=1-9 for 2-10 characters typed (definitely not
;   'Y','N','R', or 'S')
;Trashes c,de
;*************************************************
GETANS:	lxi	d,COMBUF
	mvi	a,BRDCON		;max chrs (10)
	stax	d			;in place for BDOS
	mov	c,a			;BRDCON
	call	GOBDOS			;returns chr count

	inx	d			;COMBUF+1
	ldax	d			;..has the byte count
	dcr	a			;just 1 chr?
	rnz				;n: error exit

	inx	d			;1st and only chr
	ldax	d
	ani	('a'-'A')xor 0FFh	;uppercase
	ret

