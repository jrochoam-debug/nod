package main

import (
	"os"
	"os/exec"
	"syscall"
	"time"
)

func main() {
	started := `C:\probe\slow-started`
	info, err := os.Stat(started)
	if err != nil {
		if file, failed := os.Create(started); failed == nil {
			file.Close()
		}
		info, err = os.Stat(started)
	}
	if err == nil {
		time.Sleep(time.Until(info.ModTime().Add(60 * time.Second)))
	}
	command := exec.Command(`C:\Program Files\WSL\wsl.exe`, os.Args[2:]...)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := command.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			os.Exit(exit.ExitCode())
		}
		os.Exit(127)
	}
}
