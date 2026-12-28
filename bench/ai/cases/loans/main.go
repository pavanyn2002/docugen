package main

import (
	"encoding/json"
	"net/http"

	"github.com/go-chi/chi/v5"
)

const (
	maxOpenLoans   = 3
	renewalLimit   = 2
	finePerDay     = 25
	maxFine        = 1000
	loanDays       = 21
	staffLoanDays  = 90
)

type request struct {
	OpenLoans   int  `json:"openLoans"`
	Staff       bool `json:"staff"`
	Renewals    int  `json:"renewals"`
	Reserved    bool `json:"reserved"`
	DaysOverdue int  `json:"daysOverdue"`
}

func fine(daysOverdue int) int {
	if daysOverdue <= 0 {
		return 0
	}
	total := daysOverdue * finePerDay
	if total > maxFine {
		return maxFine
	}
	return total
}

func borrow(w http.ResponseWriter, r *http.Request) {
	var body request
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if !body.Staff && body.OpenLoans >= maxOpenLoans {
		http.Error(w, "too many open loans", http.StatusConflict)
		return
	}
	days := loanDays
	if body.Staff {
		days = staffLoanDays
	}
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]int{"days": days})
}

func renew(w http.ResponseWriter, r *http.Request) {
	var body request
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if body.Reserved || body.Renewals >= renewalLimit {
		http.Error(w, "cannot renew", http.StatusConflict)
		return
	}
	json.NewEncoder(w).Encode(map[string]int{"renewals": body.Renewals + 1})
}

func giveBack(w http.ResponseWriter, r *http.Request) {
	var body request
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	json.NewEncoder(w).Encode(map[string]int{"fineCents": fine(body.DaysOverdue)})
}

func main() {
	r := chi.NewRouter()
	r.Post("/loans", borrow)
	r.Post("/loans/renew", renew)
	r.Post("/loans/return", giveBack)
	http.ListenAndServe(":8080", r)
}
