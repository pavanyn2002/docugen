package users

import (
	"database/sql"

	"gorm.io/gorm"
)

type UserModel struct {
	ID           uint    `gorm:"primaryKey"`
	Username     string  `gorm:"column:username"`
	Email        string  `gorm:"column:email;uniqueIndex"`
	Image        *string `gorm:"column:image"`
	PasswordHash string  `gorm:"column:password;not null"`
	Nickname     sql.NullString
	Secret       string `gorm:"-"`
	cache        map[string]string
}

func (UserModel) TableName() string {
	return "users"
}

type FollowModel struct {
	gorm.Model
	Following    UserModel
	FollowingID  uint
	FollowedBy   UserModel
	FollowedByID uint
}

// Not a model: no gorm tag, no gorm.Model, never migrated.
type LoginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

// A model only because it is migrated.
type AuditEntry struct {
	ID     uint
	Action string
}

func AutoMigrate(db *gorm.DB) {
	db.AutoMigrate(&UserModel{}, &AuditEntry{})
}
