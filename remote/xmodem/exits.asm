;***Exit****************
;Timeout waiting for NAK
;***********************
NTOERR:	call	CANABT
	db	'Init timeou','t'+80h	

;***Exit*************
;Write fail from CP/M
;********************
WFAIL:	call	CANABT			;Cancel and abort
	db  'Disk write fai','l'+80h	;CP/M error

;***Exit************************
;Transmitter timeout: the UART's
;CTS signal is probably not true.
;On Entry:
;  a=0
;********************************
TXBTO:	mov	b,a		;b=0: don't close file
	call	ABORT
	db	'UART Tx fai','l'+80h

;***Exit**************************************
;Receiver sent us a CAN, so abort with message
;a=0
;*********************************************
RXCAN:	mov	b,a		;0 for no flush
	call	ABORT
	db	'by receive','r'+80h

;***Exit****************************************
;Cancel and Abort - if receiving, send a CAN.
;If sending, send an EOT. Then tidy up and quit.
;On Entry:
; top-of-stack = address of MSB-terminated
; XMODE = 00h if sending
;       = X1h if receiving and not flushing
;       = X2h if flushing when ^C came
;       = 8Xh if we have ever written to disk
;***********************************************
CANABT:	lda	XMODE		;Sending or receiving?
	mov	b,a		;remember for ABORT
	ora	a		;0 means sending

	mvi	a,CAN
	jnz	CAB1
	mvi	a,EOT

CAB1:	call	TXBYTE

;Fall into ABORT to close file and report

;***Exit*****************************************
;Abort - close file if writing, erase it if no
;records were written to disk
;On Entry:
;  b = XMODE (NZ means we need to close the file)
; top-of-stack = address of MSB-terminated
;  XMODE = 0 for sending, <>0 for receiving
;************************************************
ABORT:	call	CILPRT
	db	'ABORT:',' '+80h

	pop	h		;message to print
	call	HLPRNT		;print string at hl

	mov	a,b		;need to close the file?
	ora	a		;0 means sending
	jz	EXIT

;We were receiving an Xmodem file. Flush the
;BUFFER unless we were already flushing when
;we got the ^C from the user
; a = XMODE value <> 0

	sta	EOFLAG		;NZ to prevent interleaved Rx
				;XMODE msb set if we were
				;..writing when ^C came
	ani	02h		;were we already flushing?
	cz	WFLUSH		;n: then flush the buffer

	jmp	RXEND

;***Exit***********
;Error closing file
;******************
FCLERR:	call	CMSGXT
	db	'FILE CLOSE FAIL! May be corrup','t'+80h

;***Exit************************
;Report that the empty file has
;been erased, and return to CP/M
;*******************************
EFEXIT:	call	CMSGXT		;succesful erase
	db	'Empty file erase','d'+80h

;***Exit*******************************************
;Print CRLF, then $-terminated string following the
;call. Fix everything for CP/M, and return to CP/M
;**************************************************
CMSGXT:	call	ILPRNT		;trashes c
	db	CR+80h		;ILPRNT adds the LF

;Fall into MSGXIT

;***Exit******************************************
;Print $-terminated string following the call, fix
;everything for CP/M, and return to CP/M
;*************************************************
MSGXIT:	pop	h		;Get message address
	call	HLPRNT

;Fall into EXIT

;***Exit******************************
;Jump to CP/M's WBOOT at address 0000.
; All exits go through here.
;*************************************
EXIT:	RST	0		;go to CP/M
