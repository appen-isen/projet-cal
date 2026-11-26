# Variables
BACKEND_DIR=backend

# Règles
all: install start

install:
	@echo "Installing backend dependencies..."
	cd $(BACKEND_DIR) && npm install

start:
	@echo "Starting backend..."
	cd $(BACKEND_DIR) && npm start

dev:
	@echo "Starting backend in watch mode..."
	cd $(BACKEND_DIR) && npm run dev

.PHONY: all install start dev
